import {createHash,randomBytes,randomUUID} from 'node:crypto';
import type {Express,Request} from 'express';
import type {Database} from './db.ts';
import {createOwner,credentialEmail,publicUser,type FocusAuth,type AuthRequest} from './auth.ts';
import {Domain,DomainError} from './domain.ts';
import type {loginChallenges} from './login-challenge.ts';
import {loginLimiter} from './login-limiter.ts';

const invitationHash=(value:string)=>createHash('sha256').update(value).digest('hex');

function emailAddress(value:unknown):string {
 const email=credentialEmail(value);
 if(!email)throw new DomainError('Introduce un correo válido.');
 return email;
}

export function registerInviteAcceptance(app:Express,db:Database,challenge:ReturnType<typeof loginChallenges>,auth:FocusAuth) {
 const attempts=loginLimiter();
 app.post('/api/invitations/accept',async(req,res)=>{
  const {token,email,password,display_name}=req.body??{};
  const invalid=()=>new DomainError('La invitación no es válida o ha caducado.',404,'INVITATION_INVALID');
  const session=await auth.readSession(req);
  if(!req.is('application/json')||(!session&&!challenge.validate(req)))
   throw new DomainError('Actualiza el acceso e inténtalo de nuevo',403,'LOGIN_CSRF');
  if(session&&req.get('X-CSRF-Token')!==session.csrf_token)
   throw new DomainError('La sesión ha cambiado. Recarga la página.',403,'CSRF');
  if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))throw invalid();
  const address=session?'':emailAddress(email);
  const wait=attempts.consume(address||session!.user_id,req.ip||'local');
  if(wait){
   res.set('Retry-After',String(wait));
   throw new DomainError('Demasiados intentos. Espera antes de volver a intentarlo',429,'RATE_LIMIT');
  }
  const hash=invitationHash(token);
  const result=await db.transaction(async()=>{
   const candidate=await db.one('SELECT workspace_id FROM invitations WHERE token_hash=$1 AND expires_at>clock_timestamp()',[hash]);
   if(!candidate)throw invalid();
   await db.one('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE',[candidate.workspace_id]);
   const invite=await db.one('DELETE FROM invitations WHERE workspace_id=$1 AND token_hash=$2 AND expires_at>clock_timestamp() RETURNING email',[candidate.workspace_id,hash]);
   if(!invite)throw invalid();
   let user;
   if(session){
    const row=await db.one('SELECT u.* FROM users u JOIN sessions s ON s.user_id=u.id WHERE u.id=$1 AND s.id=$2 AND s.expires_at>$3 AND focus_ascii_fold(u.email)=focus_ascii_fold($4)',[session.user_id,session.id,new Date().toISOString(),invite.email]);
    if(!row)throw new DomainError('Inicia sesión con el correo al que se envió la invitación.',403,'INVITATION_EMAIL');
    user=publicUser(row);
   }else{
    if(address!==invite.email)throw invalid();
    if(await db.one('SELECT 1 FROM users WHERE focus_ascii_fold(email)=focus_ascii_fold($1)',[address]))
     throw new DomainError('Ya tienes cuenta. Inicia sesión para aceptar la invitación.',409,'SIGN_IN_REQUIRED');
    if(typeof password!=='string'||password.length<12||password.length>256)
     throw new DomainError('La contraseña debe tener entre 12 y 256 caracteres.');
    if(display_name!==undefined&&(typeof display_name!=='string'||display_name.length>120||display_name.includes('\0')))
     throw new DomainError('Introduce un nombre válido de hasta 120 caracteres.');
    try{
     user=await createOwner(db,{email:address,password,display_name:display_name?.trim()});
    }catch(error){
     if((error as {code?:string}).code==='23505')
      throw new DomainError('Ya tienes cuenta. Inicia sesión para aceptar la invitación.',409,'SIGN_IN_REQUIRED');
     throw error;
    }
   }
   const workspace_id=String(candidate.workspace_id);
   const project=await db.one('SELECT id FROM projects WHERE workspace_id=$1',[workspace_id]);
   if(!project)throw invalid();
   await db.run("INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES($1,$2,'member',$3) ON CONFLICT(workspace_id,user_id) DO NOTHING",
    [workspace_id,user.id,new Date().toISOString()]);
   const signedIn=session?null:await auth.signIn(address,password);
   if(!session&&!signedIn)throw new DomainError('No se pudo iniciar la sesión de la invitación.',500);
   return {user,workspace_id,project_id:String(project.id),csrfToken:session?.csrf_token??signedIn!.csrfToken,headers:signedIn?.headers};
  });
  const {headers,...payload}=result;
  if(headers)auth.copyCookies(res,headers);
  if(!session)challenge.clear(res);
  res.json(payload);
 });
}

export function registerSharing(app:Express,db:Database) {
 async function ownerWorkspace<T>(req:AuthRequest,action:(id:string)=>Promise<T>) {
  return db.transaction(async()=>{
   const {user_id,workspace_id}=req.auth!;
   if(!await db.one('SELECT id FROM workspaces WHERE id=$1 AND owner_user_id=$2 AND NOT is_personal FOR UPDATE',[workspace_id,user_id]))
    throw new DomainError('Solo la persona propietaria puede gestionar el acceso.',403,'FORBIDDEN');
   return action(workspace_id);
  });
 }

 app.get('/api/workspaces',async(req:AuthRequest,res)=>{
  const workspaces=await db.all(`SELECT w.id,COALESCE(p.name,w.name) AS name,w.is_personal,m.role,p.id AS project_id
    FROM workspace_members m JOIN workspaces w ON w.id=m.workspace_id
    LEFT JOIN projects p ON p.workspace_id=w.id AND NOT w.is_personal
    WHERE m.user_id=$1 ORDER BY w.is_personal DESC,name`,[req.auth!.user_id]);
  res.json({workspaces});
 });

 app.post('/api/shared-projects',async(req:AuthRequest,res)=>{
  const name=typeof req.body?.name==='string'?req.body.name.trim():'';
  if(!name||name.length>250||name.includes('\0'))throw new DomainError('Introduce un nombre de hasta 250 caracteres.');
  const {user_id}=req.auth!;
  const workspace_id=randomUUID(), createdAt=new Date().toISOString();
  const {id:project_id}=await db.transaction(async()=>{
   await db.run('INSERT INTO workspaces(id,name,owner_user_id,created_at,is_personal) VALUES($1,$2,$3,$4,FALSE)',[workspace_id,name,user_id,createdAt]);
   await db.run("INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES($1,$2,'owner',$3)",[workspace_id,user_id,createdAt]);
   return new Domain(db,{workspace_id,user_id}).createEntity('projects',{name});
  });
  res.status(201).json({workspace_id,project_id});
 });

 app.get('/api/invitations',async(req:AuthRequest,res)=>{
  res.json(await ownerWorkspace(req,async id=>{
   const invitations=await db.all('SELECT id,email,expires_at FROM invitations WHERE workspace_id=$1 AND expires_at>clock_timestamp() ORDER BY expires_at',[id]);
   const members=await db.all('SELECT u.id,u.email,u.display_name,m.role FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=$1 ORDER BY m.role DESC,u.email',[id]);
   return {invitations,members};
  }));
 });

 app.post('/api/invitations',async(req:AuthRequest,res)=>{
  const email=emailAddress(req.body?.email);
  const token=randomBytes(32).toString('hex');
  const expires_at=new Date(Date.now()+7*86400000).toISOString();
  await ownerWorkspace(req,async id=>{
   if(await db.one('SELECT 1 FROM workspace_members m JOIN users u ON u.id=m.user_id WHERE m.workspace_id=$1 AND focus_ascii_fold(u.email)=focus_ascii_fold($2)',[id,email]))
    throw new DomainError('Esta persona ya tiene acceso al proyecto.',409,'ALREADY_MEMBER');
   await db.run(`INSERT INTO invitations(id,workspace_id,email,token_hash,expires_at) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(workspace_id,email) DO UPDATE SET id=excluded.id,token_hash=excluded.token_hash,expires_at=excluded.expires_at`,
    [randomUUID(),id,email,invitationHash(token),expires_at]);
  });
  res.status(201).json({token,expires_at});
 });

 function idParam(req:Request){return String(req.params.id);}
 app.delete('/api/invitations/:id',async(req:AuthRequest,res)=>{
  await ownerWorkspace(req,id=>db.run('DELETE FROM invitations WHERE workspace_id=$1 AND id=$2',[id,idParam(req)]));
  res.status(204).end();
 });

 app.delete('/api/members/:id',async(req:AuthRequest,res)=>{
  await ownerWorkspace(req,id=>db.run("DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2 AND role='member'",[id,idParam(req)]));
  res.status(204).end();
 });
}
