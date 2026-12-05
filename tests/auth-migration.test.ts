import assert from 'node:assert/strict';
import {createHash, randomUUID, scryptSync} from 'node:crypto';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {Pool} from 'pg';
import {createApp} from '../server/app.ts';
import {Database, migrateDatabase, verifyMigrations} from '../server/db.ts';
import {postgresTestUrl} from './postgres-fixture.ts';

test('Better Auth migration retains existing credentials and relationships, revokes old sessions and keeps registration closed', async () => {
 const url=postgresTestUrl();
 const schema=`focus_test_${randomUUID().replaceAll('-','')}`;
 const admin=new Pool({connectionString:url,max:1});
 await admin.query(`CREATE SCHEMA "${schema}"`);
 const db=new Database(url,{schema});
 let server:ReturnType<ReturnType<typeof createApp>['listen']>|undefined;
 try {
  await db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,checksum TEXT NOT NULL,applied_at TEXT NOT NULL)');
  const now='2026-10-25T10:00:00.000Z';
  for(const [index,name] of ['001_initial.sql','002_language.sql','003_shared_projects.sql'].entries()){
   const sql=readFileSync(new URL('../migrations/postgres/'+name,import.meta.url),'utf8');
   await db.exec(sql);
   await db.run('INSERT INTO schema_migrations VALUES($1,$2,$3,$4)',[index+1,name,createHash('sha256').update(sql).digest('hex'),now]);
  }
  const credentials=[
   {id:'legacy-owner',email:'legacy-owner@example.test',password:'Fictional-legacy-migration-2026!',salt:'a'.repeat(32),modern:false},
   {id:'legacy-guest',email:'legacy-guest@example.test',password:'Fictional-v2-migration-2026!',salt:'b'.repeat(32),modern:true},
  ];
  for(const {id,email,password,salt,modern} of credentials){
   const hash=modern
    ? 'scrypt-v2:32768:8:3:'+salt+':'+scryptSync(password,salt,64,{N:32768,r:8,p:3,maxmem:64*1024*1024}).toString('hex')
    : salt+':'+scryptSync(password,salt,64).toString('hex');
   await db.run("INSERT INTO users(id,email,password_hash,display_name,created_at,language) VALUES($1,$2,$3,$1,$4,'en')",[id,email,hash,now]);
   await db.run('INSERT INTO workspaces(id,name,owner_user_id,created_at) VALUES($1,$2,$3,$4)',[id+'-personal','Fictional personal workspace',id,now]);
   await db.run("INSERT INTO workspace_members VALUES($1,$2,'owner',$3)",[id+'-personal',id,now]);
  }
  await db.run("INSERT INTO workspaces(id,name,owner_user_id,created_at,is_personal) VALUES('shared','Fictional shared workspace','legacy-owner',$1,FALSE)",[now]);
  await db.run("INSERT INTO workspace_members VALUES('shared','legacy-owner','owner',$1),('shared','legacy-guest','member',$1)",[now]);
  await db.run("INSERT INTO projects(id,workspace_id,name,slug,created_at,updated_at) VALUES('project','shared','Fictional shared project','fictional-shared-project',$1,$1)",[now]);
  await db.run("INSERT INTO tasks(id,workspace_id,project_id,title,created_by_user_id,created_at,updated_at) VALUES('task','shared','project','Fictional task','legacy-owner',$1,$1)",[now]);
  const retiredToken='f'.repeat(64);
  await db.run("INSERT INTO sessions(id_hash,user_id,csrf_token,expires_at,created_at) VALUES($1,'legacy-owner','fictional-retired-csrf','2099-01-01',$2)",[createHash('sha256').update(retiredToken).digest('hex'),now]);

  await db.run("UPDATE users SET email='invalid@example.1' WHERE id='legacy-owner'");
  await assert.rejects(migrateDatabase(db),{code:'FA004'});
  assert.equal((await db.one('SELECT count(*)::int AS count FROM sessions'))?.count,1);
  await db.run("UPDATE users SET email='Legacy-Owner@example.test' WHERE id='legacy-owner'");
  await migrateDatabase(db);
  assert.deepEqual((await verifyMigrations(db)).map(entry=>entry.version),[1,2,3,4]);
  assert.equal((await db.one('SELECT count(*)::int AS count FROM sessions'))?.count,0);
  assert.equal((await db.one("SELECT count(*)::int AS count FROM auth_accounts WHERE provider_id='credential'"))?.count,2);
  assert.equal((await db.one("SELECT count(*)::int AS count FROM information_schema.columns WHERE table_schema=$1 AND table_name='users' AND column_name='password_hash'",[schema]))?.count,0);

  server=createApp(db).listen(0,'127.0.0.1');
  await once(server,'listening');
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  const base=`http://127.0.0.1:${address.port}`;
  assert.equal((await fetch(base+'/api/state',{headers:{Cookie:'focus_session='+retiredToken}})).status,401);

  const fakeSignup={email:'uninvited@example.test',password:'Fictional-uninvited-2026!',name:'Uninvited'};
  for(const endpoint of ['/api/auth/sign-up/email','/api/auth/sign-in/email']){
   const response=await fetch(base+endpoint,{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},body:JSON.stringify(endpoint.includes('sign-up')?fakeSignup:credentials[0])});
   assert.equal(response.ok,false);
   assert.equal(response.headers.get('set-cookie'),null);
  }
  assert.equal((await db.one('SELECT count(*)::int AS count FROM users'))?.count,2);
  assert.equal((await db.one('SELECT count(*)::int AS count FROM sessions'))?.count,0);

  for(const {id,email,password} of credentials){
   const challenge=await fetch(base+'/api/session/challenge');
   assert.equal(challenge.status,200);
   const {loginToken}=await challenge.json();
   const login=await fetch(base+'/api/session',{method:'POST',headers:{Origin:base,'Content-Type':'application/json',
    Cookie:challenge.headers.get('set-cookie')!.split(';')[0],'X-Login-CSRF':loginToken},body:JSON.stringify({email,password})});
   assert.equal(login.status,200,await login.clone().text());
   assert.equal((await login.json()).user.id,id);
   const cookie=login.headers.getSetCookie().find(value=>/^focus_auth=/.test(value));
   assert.ok(cookie);
   const state=await fetch(base+'/api/state',{headers:{Cookie:cookie.split(';')[0],'X-Focus-Workspace':'shared'}});
   assert.equal(state.status,200,await state.clone().text());
   const snapshot=await state.json();
   assert.equal(snapshot.user.language,'en');
   assert.equal(snapshot.projects[0].id,'project');
   assert.equal(snapshot.tasks[0].id,'task');
  }
 } finally {
  if(server) await new Promise<void>((resolve,reject)=>server!.close(error=>error?reject(error):resolve()));
  await db.close();
  try {await admin.query(`DROP SCHEMA "${schema}" CASCADE`);} finally {await admin.end();}
 }
});
