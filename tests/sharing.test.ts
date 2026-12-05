import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {test} from 'node:test';
import {createApp} from '../server/app.ts';
import {createOwner} from '../server/auth.ts';
import {createTestDatabase} from './postgres-fixture.ts';
import type {Snapshot} from '../shared/contracts.ts';

const ownerEmail = 'owner@example.test';
const guestEmail = 'guest@example.test';
const outsiderEmail = 'outsider@example.test';
const password = 'Fictional-sharing-password!';

async function fixture() {
 const database = await createTestDatabase();
 const {db} = database;
 await createOwner(db, {email: ownerEmail, password});
 await createOwner(db, {email: outsiderEmail, password});
 const server = createApp(db).listen(0, '127.0.0.1');
 await once(server, 'listening');
 const address = server.address();
 assert.ok(address && typeof address !== 'string');
 const base = `http://127.0.0.1:${address.port}`;
 function client(cookie?: string, csrfToken?: string, workspace?: string) {
  async function request(method: string, path: string, data?: unknown, overrides?: Record<string, string>) {
   const headers = new Headers({'Content-Type': 'application/json', Origin: base});
   if (cookie) headers.set('Cookie', cookie);
   if (csrfToken) headers.set('X-CSRF-Token', csrfToken);
   if (workspace) headers.set('X-Focus-Workspace', workspace);
   for (const [name, value] of Object.entries(overrides ?? {})) headers.set(name, value);
   return fetch(base + '/api' + path, {
    method,
    headers,
    body: data === undefined ? undefined : JSON.stringify(data)
   });
  }
  async function json<T>(method: string, path: string, data?: unknown): Promise<T> {
   const response = await request(method, path, data);
   assert.ok(response.ok, `${method} ${path}: ${response.status} ${await response.clone().text()}`);
   return response.json() as Promise<T>;
  }
  return {request, json, scope: (id: string) => client(cookie, csrfToken, id)};
 }
 async function activated(response: Response) {
  assert.ok(response.ok, `Session response: ${response.status} ${await response.clone().text()}`);
  const session = await response.json() as {csrfToken: string; workspace_id?: string; project_id?: string};
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie);
  return {...session, ...client(cookie.split(';')[0], session.csrfToken)};
 }
 async function challengedPost(path: string, data: unknown) {
  const challenge = await client().request('GET', '/session/challenge');
  assert.equal(challenge.status, 200);
  const {loginToken} = await challenge.json();
  const cookie = challenge.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  return fetch(base + '/api' + path, {
   method: 'POST',
   headers: {'Content-Type': 'application/json', Origin: base, Cookie: cookie, 'X-Login-CSRF': loginToken},
   body: JSON.stringify(data)
  });
 }
 async function close() {
  try {
   await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  } finally {
   await database.close();
  }
 }
 const login = async (email: string) => activated(await challengedPost('/session', {email, password}));
 const redeem = (data: unknown) => challengedPost('/invitations/accept', data);
 return {db, anonymous: client(), activated, login, redeem, close};
}

interface SharedProject {workspace_id: string; project_id: string}
interface Invitations {invitations: {id: string; email: string; expires_at: string}[]; members: {id: string; email: string; role: string}[]}
interface Workspaces {workspaces: {id: string; is_personal: boolean; project_id: string | null}[]}

const signup = {email: guestEmail, password, display_name: 'Invitada ficticia'};

test('an invitation creates one account, grants one shared project and supports revocation', async () => {
 const f = await fixture();
 try {
  const owner = await f.login(ownerEmail);
  const outsider = await f.login(outsiderEmail);
  const shared = await owner.json<SharedProject>('POST', '/shared-projects', {name: 'Proyecto común'});
  const scope = owner.scope(shared.workspace_id);
  assert.equal((await f.anonymous.request('POST', '/invitations', {email: guestEmail})).status, 401);
  assert.equal((await outsider.scope(shared.workspace_id).request('GET', '/state')).ok, false);

  const {token} = await scope.json<{token: string}>('POST', '/invitations', {email: guestEmail});
  const pending = await scope.json<Invitations>('GET', '/invitations');
  assert.equal(pending.invitations.length, 1);
  assert.equal(pending.invitations[0].email, guestEmail);
  assert.ok(Date.parse(pending.invitations[0].expires_at) > Date.now());
  assert.equal(JSON.stringify(pending).includes(token), false);
  const digest = (await f.db.one<{token_hash: string}>('SELECT token_hash FROM invitations WHERE id=$1', [pending.invitations[0].id]))?.token_hash;
  assert.equal(typeof digest, 'string');
  assert.notEqual(digest, token);
  assert.equal((await f.redeem({...signup, token: 'invalid'})).ok, false);

  assert.equal((await f.anonymous.request('POST', '/invitations/accept', {...signup, token})).ok, false);
  const redemptions = await Promise.all([
   f.redeem({...signup, token}),
   f.redeem({...signup, token})
  ]);
  assert.equal(redemptions.filter(response => response.ok).length, 1);
  assert.ok(redemptions.every(response => response.status < 500));
  const guest = await f.activated(redemptions.find(response => response.ok)!);
  assert.equal(guest.workspace_id, shared.workspace_id);
  assert.equal(guest.project_id, shared.project_id);
  assert.equal((await f.redeem({...signup, token})).ok, false);
  assert.equal((await f.db.one<{count: number}>('SELECT count(*)::int AS count FROM users WHERE email=$1', [guestEmail]))?.count, 1);

  const workspaces = await guest.json<Workspaces>('GET', '/workspaces');
  assert.equal(workspaces.workspaces.length, 2);
  assert.ok(workspaces.workspaces.some(workspace => workspace.id === shared.workspace_id && workspace.project_id === shared.project_id));
  const guestScope = guest.scope(shared.workspace_id);
  assert.equal((await guestScope.request('POST', '/invitations', {email: 'third@example.test'})).ok, false);

  const privateState = await owner.json<Snapshot>('POST', '/tasks', {text: 'Tarea privada del dueño', request_id: randomUUID()});
  const privateTask = privateState.tasks.find(item => item.title === 'Tarea privada del dueño');
  assert.ok(privateTask);
  await owner.json('PUT', '/focus/daily/2026-10-16', {task_ids: [privateTask.id]});
  await owner.json('POST', '/journals/2026-10-16/blocks', {text: 'Nota privada', request_id: randomUUID(), revision: 0});
  assert.equal((await guestScope.request('POST', '/projects', {name: 'Segundo proyecto'})).status, 403);
  assert.equal((await guestScope.request('POST', '/goals', {title: 'Objetivo ajeno al proyecto'})).status, 403);
  await scope.json('POST', '/journals/2026-10-16/blocks', {text: 'Nota privada dentro del espacio común', request_id: randomUUID(), revision: 0});
  const created = await scope.json<Snapshot>('POST', '/tasks', {text: 'Tarea común', request_id: randomUUID()});
  const task = created.tasks.find(item => item.title === 'Tarea común');
  assert.ok(task);
  assert.equal(task.project_id, shared.project_id);
  await scope.json('PUT', '/focus/daily/2026-10-16', {task_ids:[task.id]});
  const guestView = await guestScope.json<Snapshot>('GET', '/state');
  assert.deepEqual(guestView.projects.map(project => project.id), [shared.project_id]);
  assert.deepEqual(guestView.tasks.map(item => item.id), [task.id]);
  assert.equal(guestView.journals.length, 0);
  assert.equal(guestView.blocks.length, 0);
  assert.equal(guestView.focus.length, 0);
  assert.equal((await guestScope.request('GET', `/tasks/${privateTask.id}/events`)).ok, false);
  assert.equal((await guestScope.request('PATCH', `/tasks/${privateTask.id}`, {status: 'completed'})).ok, false);
  assert.equal((await guestScope.request('POST', '/tasks', {text: 'Vínculo fuera del proyecto', request_id: randomUUID(), parent_task_id: privateTask.id})).ok, false);
  const exported = await guestScope.json<Snapshot>('GET', '/export');
  assert.deepEqual(exported.tasks.map(item => item.id), [task.id]);
  assert.equal(exported.journals.length, 0);

  await guestScope.json('PATCH', `/tasks/${task.id}`, {status: 'completed'});
  const updated = await scope.json<Snapshot>('GET', '/state');
  assert.equal(updated.tasks.find(item => item.id === task.id)?.status, 'completed');
  const members = await scope.json<Invitations>('GET', '/invitations');
  const membership = members.members.find(member => member.email === guestEmail);
  assert.ok(membership);
  assert.ok(updated.events.some(event => event.task_id === task.id && event.event_type === 'completed' && event.actor_user_id === membership.id));
  assert.equal((await outsider.scope(shared.workspace_id).request('GET', `/tasks/${task.id}/events`)).ok, false);

  assert.ok((await scope.request('DELETE', `/members/${membership.id}`)).ok);
  assert.equal((await guestScope.request('GET', '/state')).ok, false);
  assert.equal((await guestScope.request('PATCH', `/tasks/${task.id}`, {status: 'pending'})).ok, false);
  const remaining = await guest.json<Workspaces>('GET', '/workspaces');
  assert.deepEqual(remaining.workspaces.map(workspace => workspace.is_personal), [true]);
 } finally {
  await f.close();
 }
});

test('redemption is email-bound and rejects expired or revoked invitations', async () => {
 const f = await fixture();
 try {
  const owner = await f.login(ownerEmail);
  const outsider = await f.login(outsiderEmail);
  const shared = await owner.json<SharedProject>('POST', '/shared-projects', {name: 'Proyecto de acceso'});
  const scope = owner.scope(shared.workspace_id);
  const existing = await scope.json<{token: string}>('POST', '/invitations', {email: outsiderEmail});
  assert.equal((await f.redeem({...signup, email: outsiderEmail, token: existing.token})).ok, false);
  assert.equal((await owner.request('POST', '/invitations/accept', {token: existing.token})).ok, false);
  assert.equal((await outsider.request('POST', '/invitations/accept', {token: existing.token}, {'X-CSRF-Token': ''})).ok, false);
  assert.ok((await outsider.request('POST', '/invitations/accept', {token: existing.token})).ok);
  assert.ok((await outsider.scope(shared.workspace_id).request('GET', '/state')).ok);

  const revoked = await scope.json<{token: string}>('POST', '/invitations', {email: guestEmail});
  const pending = await scope.json<Invitations>('GET', '/invitations');
  const invitation = pending.invitations.find(item => item.email === guestEmail);
  assert.ok(invitation);
  assert.ok((await scope.request('DELETE', `/invitations/${invitation.id}`)).ok);
  assert.equal((await f.redeem({...signup, token: revoked.token})).ok, false);
  const expired = await scope.json<{token: string}>('POST', '/invitations', {email: guestEmail});
  await f.db.run('UPDATE invitations SET expires_at=$1 WHERE workspace_id=$2 AND email=$3', ['2000-01-01T00:00:00.000Z', shared.workspace_id, guestEmail]);
  assert.equal((await f.redeem({...signup, token: expired.token})).ok, false);
  assert.equal((await f.db.one<{count: number}>('SELECT count(*)::int AS count FROM users WHERE email=$1', [guestEmail]))?.count, 0);
 } finally {
  await f.close();
 }
});

test('invitation redemption rolls back account and membership when Better Auth cannot issue a session', async () => {
 const f=await fixture();
 try {
  const owner=await f.login(ownerEmail);
  const shared=await owner.json<SharedProject>('POST','/shared-projects',{name:'Proyecto de prueba transaccional'});
  const scope=owner.scope(shared.workspace_id);
  const {token}=await scope.json<{token:string}>('POST','/invitations',{email:guestEmail});

  await f.db.exec(`CREATE FUNCTION reject_test_session() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fictional session insert failure'; END $$;
    CREATE TRIGGER reject_test_session BEFORE INSERT ON sessions
    FOR EACH ROW EXECUTE FUNCTION reject_test_session();`);
  const failed=await f.redeem({...signup,token});
  assert.equal(failed.status,500);
  assert.equal(failed.headers.get('set-cookie'),null);
  assert.equal(await f.db.one('SELECT id FROM users WHERE email=$1',[guestEmail]),undefined);
  assert.equal((await scope.json<Invitations>('GET','/invitations')).invitations.length,1);
  assert.equal((await scope.json<Invitations>('GET','/invitations')).members.length,1);

  await f.db.exec('DROP TRIGGER reject_test_session ON sessions');
  assert.equal((await f.redeem({...signup,token})).status,200);
 } finally {
  await f.close();
 }
});
