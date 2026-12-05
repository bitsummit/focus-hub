import {randomBytes,randomUUID,scrypt,timingSafeEqual,createHmac} from 'node:crypto';
import {betterAuth} from 'better-auth';
import {email as emailSchema} from 'zod';
import type {Database} from './db.ts';
import type {Request,Response,NextFunction} from 'express';
import type {AuthContext,User} from '../shared/contracts.ts';
import {transaction} from './db.ts';
export interface AuthRequest extends Request {auth?:AuthContext; session?:FocusSession}
export function publicUser(row:Record<string,unknown>):User {
 const {id,email,display_name,timezone,theme,preferred_task_view,week_start_day,created_at,language}=row;
 return {id,email,display_name,timezone,theme,preferred_task_view,week_start_day,created_at,language} as User;
}
// OWASP scrypt configuration N=2^15, r=8, p=3 (~32 MiB). Versioned for future upgrades.
const passwordCost={N:32768,r:8,p:3,maxmem:64*1024*1024};
async function hashPassword(password:string){
 const salt=randomBytes(16).toString('hex');
 return `scrypt-v2:32768:8:3:${salt}:${(await derivePassword(password,salt,passwordCost)).toString('hex')}`;
}
function validatePassword(password:string){if(typeof password!=='string'||password.length<12||password.length>256)throw new Error('La contraseña debe tener entre 12 y 256 caracteres');}
function passwordParts(stored:string){
 const modern=/^scrypt-v2:32768:8:3:([a-f0-9]{32}):([a-f0-9]{128})$/.exec(stored);
 const legacy=/^([a-f0-9]{32}):([a-f0-9]{128})$/.exec(stored);
 const match=modern||legacy;
 return match?{salt:match[1],expected:Buffer.from(match[2],'hex'),cost:modern?passwordCost:{N:16384,r:8,p:1,maxmem:32*1024*1024}}:null;
}
let activePasswordChecks=0;
async function derivePassword(password:string,salt:string,cost:typeof passwordCost):Promise<Buffer>{
 if(activePasswordChecks>=2)throw Object.assign(new Error('El acceso está ocupado. Vuelve a intentarlo en unos segundos'),{status:503,code:'AUTH_BUSY'});
 activePasswordChecks++;
 try {
  return await new Promise<Buffer>((resolve,reject)=>scrypt(password,salt,64,cost,(error,key)=>error?reject(error):resolve(key)));
 }finally{activePasswordChecks--;}
}
/** Online verification stays off the event loop and has a fixed memory/concurrency budget. */
async function verifyPassword(password:string,stored:string):Promise<boolean>{
 const parts=passwordParts(stored);if(!parts)return false;
 return timingSafeEqual(await derivePassword(password,parts.salt,parts.cost),parts.expected);
}
const validEmail=emailSchema().max(254);
export function credentialEmail(value:unknown){
 if(typeof value!=='string')return null;
 const normalized=value.trim().toLowerCase();
 return validEmail.safeParse(normalized).success?normalized:null;
}
export async function createOwner(db:Database,input:{email:string;password:string;display_name?:string}) {
 const email=credentialEmail(input.email);
 if(!email)throw new Error('Correo no válido');
 validatePassword(input.password);
 const id=randomUUID(), now=new Date().toISOString(), workspace=randomUUID();
 const hash=await hashPassword(input.password);
 return transaction(db,async()=>{
  await db.run('INSERT INTO users(id,email,display_name,created_at) VALUES($1,$2,$3,$4)',[id,email,(input.display_name||'Mi espacio').slice(0,120),now]);
  await db.run("INSERT INTO auth_accounts(id,account_id,provider_id,user_id,password,created_at,updated_at) VALUES($1,$1,'credential',$1,$2,$3,$3)",[id,hash,now]);
  await db.run('INSERT INTO workspaces(id,name,owner_user_id,created_at) VALUES($1,$2,$3,$4)',[workspace,'Mi espacio de trabajo',id,now]);
  await db.run('INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES($1,$2,$3,$4)',[workspace,id,'owner',now]);
  return publicUser((await db.one('SELECT * FROM users WHERE id=$1',[id]))!);
 });
}
/** Local administration only. The user lock serializes rotation with session issuance. */
export async function changePassword(db:Database,input:{email:string;password:string}){
 validatePassword(input.password);
 const hash=await hashPassword(input.password);
 await transaction(db,async()=>{
  const row=await db.one('SELECT id FROM users WHERE focus_ascii_fold(email)=focus_ascii_fold($1) FOR UPDATE',[input.email.trim()]);
  if(!row)throw new Error('No se encontró la cuenta indicada');
  await db.run("UPDATE auth_accounts SET password=$1,updated_at=CURRENT_TIMESTAMP WHERE user_id=$2 AND provider_id='credential'",[hash,row.id]);
  await db.run('DELETE FROM sessions WHERE user_id=$1',[row.id]);
 });
}
interface FocusSession {id:string;user_id:string;csrf_token:string}
const localSecret=randomBytes(32).toString('hex');

export function configureAuth(db:Database) {
 const configured=process.env.BETTER_AUTH_SECRET;
 if((configured&&configured.length<32)||(!configured&&(process.env.NODE_ENV==='production'||process.env.CODESPACES==='true')))
  throw new Error('Configura BETTER_AUTH_SECRET con al menos 32 caracteres aleatorios.');
 const secret=configured||localSecret;
 const secure=process.env.CODESPACES==='true'||process.env.COOKIE_SECURE==='true'||!!process.env.FOCUS_PUBLIC_ORIGIN?.startsWith('https:');
 const name=secure?'__Host-focus_auth':'focus_auth';
 const auth=betterAuth({
  database:db.authPool,
  baseURL:process.env.FOCUS_PUBLIC_ORIGIN||'http://localhost:3000',
  secret,
  logger:{disabled:true},
  emailAndPassword:{enabled:true,disableSignUp:true,minPasswordLength:12,maxPasswordLength:256,
   password:{hash:hashPassword,verify:({hash,password})=>verifyPassword(password,hash)}},
  user:{modelName:'users',fields:{name:'display_name',emailVerified:'email_verified',createdAt:'created_at',updatedAt:'auth_updated_at'}},
  account:{modelName:'auth_accounts',fields:{accountId:'account_id',providerId:'provider_id',userId:'user_id',accessToken:'access_token',
   refreshToken:'refresh_token',idToken:'id_token',accessTokenExpiresAt:'access_token_expires_at',refreshTokenExpiresAt:'refresh_token_expires_at',
   createdAt:'created_at',updatedAt:'updated_at'}},
  session:{modelName:'sessions',expiresIn:7*86400,disableSessionRefresh:true,cookieCache:{enabled:false},
   fields:{userId:'user_id',expiresAt:'expires_at',createdAt:'created_at',updatedAt:'updated_at',ipAddress:'ip_address',userAgent:'user_agent'}},
  verification:{modelName:'auth_verifications',fields:{expiresAt:'expires_at',createdAt:'created_at',updatedAt:'updated_at'}},
  advanced:{useSecureCookies:false,defaultCookieAttributes:{httpOnly:true,secure,sameSite:'strict',path:'/'},
   cookies:{session_token:{name}},database:{generateId:'uuid'}},
 });
 function csrf(token:string){return createHmac('sha256',secret).update('focus-session-csrf:').update(token).digest('hex');}
 function requestHeaders(req:Request){
  const cookie=req.headers.cookie||'';
  const matches=cookie.split(';').filter(part=>part.trim().startsWith(name+'='));
  return new Headers(matches.length===1 ? {cookie:matches[0].trim()} : {});
 }
 function copyCookies(response:Response,headers:Headers){
  for(const cookie of headers.getSetCookie())response.append('Set-Cookie',cookie);
 }
 return {
  async readSession(req:Request):Promise<FocusSession|null>{
   const result=await auth.api.getSession({headers:requestHeaders(req)});
   return result?{id:result.session.id,user_id:result.session.userId,csrf_token:csrf(result.session.token)}:null;
  },
  async signIn(email:string,password:string){
   // Share the transaction and user lock with administrative password rotation.
   return db.transaction(async()=>{
    await db.one('SELECT id FROM users WHERE focus_ascii_fold(email)=focus_ascii_fold($1) FOR UPDATE',[email]);
    const result=await auth.api.signInEmail({body:{email,password},asResponse:true});
    if(result.status===401||result.status===400)return null;
    if(!result.ok)throw new Error('Better Auth could not create the session.');
    const {user,token}=await result.json() as {user:{id:string};token:string};
    const row=await db.one('SELECT * FROM users WHERE id=$1',[user.id]);
    // Bound opportunistic cleanup; the selected rows are already expired.
    await db.run('DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE expires_at<=CURRENT_TIMESTAMP ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED)');
    return {user:publicUser(row!),csrfToken:csrf(token),headers:result.headers};
   });
  },
  async signOut(req:Request,res:Response){
   const result=await auth.api.signOut({headers:requestHeaders(req),asResponse:true});
   if(!result.ok)throw new Error('Better Auth could not revoke the session.');
   copyCookies(res,result.headers);
  },
  copyCookies,
 };
}
export type FocusAuth=ReturnType<typeof configureAuth>;
export function authMiddleware(db:Database,auth:FocusAuth){return async(req:AuthRequest,res:Response,next:NextFunction)=>{
 const session=await auth.readSession(req);if(!session){res.status(401).json({code:'UNAUTHENTICATED',message:'Inicia sesión para continuar'});return;}
 const requested=req.get('X-Focus-Workspace');
 const member=requested===undefined
  ? await db.one('SELECT w.id AS workspace_id FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id AND m.user_id=$1 WHERE w.owner_user_id=$1 AND w.is_personal',[session.user_id])
  : await db.one('SELECT workspace_id FROM workspace_members WHERE user_id=$1 AND workspace_id=$2',[session.user_id,requested]);
 if(!member){res.status(403).json({code:'FORBIDDEN',message:'No tienes acceso a este espacio'});return;}
 req.auth={user_id:session.user_id,workspace_id:String(member.workspace_id)};req.session=session;
 if(!['GET','HEAD','OPTIONS'].includes(req.method)&&req.headers['x-csrf-token']!==session.csrf_token){res.status(403).json({code:'CSRF',message:'La sesión ha cambiado. Recarga la página e inténtalo de nuevo'});return;}
 next();
};}
export function sameOrigin(req:Request,res:Response,next:NextFunction){
 const origin=req.headers.origin;
 const reject=(reason:string)=>{
  if(process.env.CODESPACES==='true'||process.env.FOCUS_DEBUG_ORIGIN==='true'){
   const normalized=(value:string|undefined)=>{try{return value?new URL(value).origin:null;}catch{return 'invalid';}};
   const site=req.headers['sec-fetch-site'];
   console.warn('FOCUS_ORIGIN_REJECTED',JSON.stringify({reason,receivedOrigin:normalized(origin),expectedOrigin:normalized(process.env.FOCUS_PUBLIC_ORIGIN),host:normalized(req.headers.host?'http://'+req.headers.host:undefined),fetchSite:typeof site==='string'&&['none','same-origin','same-site','cross-site'].includes(site)?site:'unknown'}));
  }
  res.status(403).json({code:'ORIGIN',message:'Origen no permitido',reason});
 };
 if(req.headers['sec-fetch-site']==='cross-site'){reject('cross_site');return;}
 const localPort=req.socket.localPort;
 const allowedHosts=[`localhost:${localPort}`,`127.0.0.1:${localPort}`,`[::1]:${localPort}`];
 try{if(process.env.FOCUS_PUBLIC_ORIGIN)allowedHosts.push(new URL(process.env.FOCUS_PUBLIC_ORIGIN).host);}catch{reject('invalid_configuration');return;}
 if(!req.headers.host||!allowedHosts.includes(req.headers.host.toLowerCase())){reject('host_mismatch');return;}
 if(origin){try{const url=new URL(origin);const configured=process.env.FOCUS_PUBLIC_ORIGIN;const matches=configured?url.origin===new URL(configured).origin:url.host===req.headers.host;
   if(origin!==url.origin){reject('invalid_origin');return;}
   const port=String(Number(process.env.PORT||3000));
   const publicUrl=configured?new URL(configured):null;
   const mode=req.headers['sec-fetch-mode'],destination=req.headers['sec-fetch-dest'];
   // Codespaces rewrites Host to this exact internal endpoint; Origin may retain HTTPS.
   // This exception is not identity: login additionally requires a one-use challenge,
   // and every authenticated write still requires the server-issued session CSRF token.
   const internalHost=`localhost:${port}`;
   const internalOrigin=url.origin===`http://${internalHost}`||url.origin===`https://${internalHost}`;
   const rewritten=process.env.CODESPACES==='true'&&publicUrl?.protocol==='https:'&&internalOrigin&&origin===url.origin&&req.headers.host===internalHost&&req.headers['sec-fetch-site']==='same-origin'&&(mode===undefined||mode==='cors'||mode==='same-origin')&&(destination===undefined||destination==='empty');
   if((!matches&&!rewritten)||!['http:','https:'].includes(url.protocol)){reject('origin_mismatch');return;}}catch{reject('invalid_origin');return;}}
 next();
}
