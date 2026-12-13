import { afterEach, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { Engine } from '../apps/server/src/engine.js';
import { Auth } from '../apps/server/src/auth.js';
import { createApp } from '../apps/server/src/app.js';
import { readServiceProfile } from '../apps/server/src/service-profile.js';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); });
async function fixture(port: number, scope?: string) {
  const parent = resolve('.local/social-validation-20261010/native-trial-profile/social-scope/fixtures');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(parent, 'local-cookie-fixture-')); await chmod(root, 0o700);
  const engine = new Engine(root, () => { throw Error('synthetic cookie test must not call an Agent'); }, true);
  const auth = new Auth(engine.store);
  const owner = auth.bootstrap(auth.prepareBootstrap()!, '合成登录用户', 'synthetic-local-cookie-password');
  const profile = readServiceProfile(scope === undefined ? {} : { RELAY_LOCAL_COOKIE_SCOPE: scope }, port);
  const app = await createApp(engine, port, undefined, undefined, profile);
  closers.push(async () => { await app.close(); await engine.shutdown(); await rm(root, { recursive: true, force: true }); });
  return { app, auth, owner, engine, host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` };
}

it('keeps daily and HTTPS cookie names while refusing an unbound or arbitrary trial scope', () => {
  expect(readServiceProfile({}).sessionCookieName).toBeUndefined();
  expect(readServiceProfile({ RELAY_LOCAL_COOKIE_SCOPE: 'port-4382' }, 4382).sessionCookieName).toBe('relay_session_4382');
  for (const scope of ['', 'relay_session', 'port-4317', 'port-04382', 'port-4383', 'port-4382;Path=/'])
    expect(() => readServiceProfile({ RELAY_LOCAL_COOKIE_SCOPE: scope }, 4382)).toThrow('试用登录范围');
  expect(() => readServiceProfile({ RELAY_LOCAL_COOKIE_SCOPE: 'port-4317' }, 4317)).toThrow('试用登录范围');
  const friends = { RELAY_SERVICE_MODE: 'friends', RELAY_PUBLIC_ORIGIN: 'https://synthetic.example.invalid', RELAY_TRUSTED_PROXY_IPS: '127.0.0.1' };
  expect(readServiceProfile(friends).sessionCookieName).toBeUndefined();
  expect(() => readServiceProfile({ ...friends, RELAY_LOCAL_COOKIE_SCOPE: 'port-4382' }, 4382)).toThrow('friends');
});

it('logging into and out of a trial leaves the daily session intact in the same host cookie jar', async () => {
  const daily = await fixture(4317), trial = await fixture(4382, 'port-4382');
  const login = async (f: typeof daily) => {
    const result = await f.app.inject({ method: 'POST', url: '/api/login', headers: { host: f.host, origin: f.origin },
      payload: { username: '合成登录用户', password: 'synthetic-local-cookie-password' } });
    expect(result.statusCode).toBe(200);
    const setCookie = String(result.headers['set-cookie']);
    expect(setCookie).toContain('HttpOnly'); expect(setCookie).toContain('SameSite=Strict');
    return { cookie: setCookie.split(';')[0]!, csrf: result.json().csrf as string };
  };
  const a = await login(daily), b = await login(trial);
  expect(a.cookie.startsWith('relay_session=')).toBe(true);
  expect(b.cookie.startsWith('relay_session_4382=')).toBe(true);
  const cookie = `${a.cookie}; ${b.cookie}`;
  const session = (f: typeof daily) => f.app.inject({ url: '/api/session', headers: { host: f.host, cookie } });
  expect((await session(daily)).statusCode).toBe(200); expect((await session(trial)).statusCode).toBe(200);
  expect((await trial.app.inject({ url: '/api/session', headers: { host: trial.host, cookie: a.cookie } })).statusCode).toBe(401);
  expect((await daily.app.inject({ url: '/api/session', headers: { host: daily.host, cookie: b.cookie } })).statusCode).toBe(401);
  const logout = await trial.app.inject({ method: 'POST', url: '/api/logout',
    headers: { host: trial.host, origin: trial.origin, cookie, 'x-relay-csrf': b.csrf } });
  expect(logout.statusCode).toBe(200);
  expect(String(logout.headers['set-cookie'])).toMatch(/^relay_session_4382=/);
  expect(trial.auth.session(b.cookie.split('=')[1])).toBeUndefined();
  expect((await session(trial)).statusCode).toBe(401);
  expect((await session(daily)).statusCode).toBe(200);
});

async function until(predicate: () => boolean, limit=1500) {
  const end=Date.now()+limit;
  while(!predicate()) {
    if(Date.now()>end)throw Error('synthetic scoped HTTP stream condition did not complete');
    await new Promise(resolve=>setTimeout(resolve,20));
  }
}
async function listen(f: Awaited<ReturnType<typeof fixture>>) {
  // The configured 4317/4382 Host and cookie scopes are real. Ephemeral TCP
  // listeners keep this test separate from any installed service on those ports.
  await f.app.listen({host:'127.0.0.1',port:0});
  return (f.app.server.address() as {port:number}).port;
}
async function call(f: Awaited<ReturnType<typeof fixture>>, port: number, path: string,
  payload?: unknown, cookie?: string, csrf?: string) {
  const body=payload===undefined?undefined:JSON.stringify(payload);
  return await new Promise<{status:number|undefined; headers:IncomingMessage['headers']; body:any}>((resolve,reject)=>{
    const request=httpRequest({host:'127.0.0.1',port,path,method:body===undefined?'GET':'POST',
      headers:{host:f.host,origin:f.origin,...(body===undefined?{}:{'content-type':'application/json','content-length':Buffer.byteLength(body)}),
        ...(cookie===undefined?{}:{cookie}),...(csrf===undefined?{}:{'x-relay-csrf':csrf})}},response=>{
      let text='';response.setEncoding('utf8');response.on('data',chunk=>{text+=chunk;});
      response.once('error',reject);response.once('end',()=>{
        try{resolve({status:response.statusCode,headers:response.headers,body:JSON.parse(text)});}catch(error){reject(error);}
      });
    });
    request.once('error',reject);request.end(body);
  });
}
async function subscribe(f: Awaited<ReturnType<typeof fixture>>, port: number, cookie: string) {
  const request=httpRequest({host:'127.0.0.1',port,path:'/api/social/events',headers:{host:f.host,cookie}});
  const response=await new Promise<IncomingMessage>((resolve,reject)=>{
    request.once('response',resolve);request.once('error',reject);request.end();
  });
  expect(response.statusCode).toBe(200);expect(response.headers['content-type']).toBe('text/event-stream');
  const stream={frames:[] as string[],heartbeats:0,ended:false,close:()=>{response.destroy();request.destroy();}};
  let pending='';response.setEncoding('utf8');response.on('data',chunk=>{
    pending+=chunk;let end:number;
    while((end=pending.indexOf('\n\n'))>=0){
      const frame=pending.slice(0,end);pending=pending.slice(end+2);
      if(frame.startsWith('event:'))stream.frames.push(frame);
      if(frame===': heartbeat')stream.heartbeats++;
    }
  });
  response.once('end',()=>{stream.ended=true;});
  await until(()=>stream.frames.length===1);
  return stream;
}

it('scoped real HTTP social streams keep combined cookies and actual heartbeats, and trial logout closes only the trial on the next event', async () => {
  const daily=await fixture(4317), trial=await fixture(4382,'port-4382');
  const dailyPort=await listen(daily),trialPort=await listen(trial);
  const login=async(f:typeof daily,port:number)=>{
    const result=await call(f,port,'/api/login',{username:'合成登录用户',password:'synthetic-local-cookie-password'});
    expect(result.status).toBe(200);
    return {cookie:String(result.headers['set-cookie']).split(';')[0]!,csrf:result.body.csrf as string};
  };
  const a=await login(daily,dailyPort),b=await login(trial,trialPort);
  expect(a.cookie).toMatch(/^relay_session=/);expect(b.cookie).toMatch(/^relay_session_4382=/);
  const cookie=`${a.cookie}; ${b.cookie}`;
  const streams:Awaited<ReturnType<typeof subscribe>>[]=[];
  try {
    const original=await subscribe(daily,dailyPort,cookie);streams.push(original);
    const isolated=await subscribe(trial,trialPort,cookie);streams.push(isolated);
    for(const nickname of ['合成试用昵称甲','合成试用昵称乙']){
      const before=isolated.frames.length;
      expect((await call(trial,trialPort,'/api/social/profile',{nickname},cookie,b.csrf)).status).toBe(200);
      await until(()=>isolated.frames.length===before+1);expect(isolated.ended).toBe(false);
    }
    // Preserve the production 15-second heartbeat; no fake timer or interval override.
    await until(()=>original.heartbeats>=1&&isolated.heartbeats>=1,16_000);
    expect(original.ended).toBe(false);expect(isolated.ended).toBe(false);
    const count=isolated.frames.length;
    const logout=await call(trial,trialPort,'/api/logout',{},cookie,b.csrf);
    expect(logout.status).toBe(200);expect(String(logout.headers['set-cookie'])).toMatch(/^relay_session_4382=/);
    trial.engine.bus.emit('social-event',{userId:trial.owner.user.id});
    await until(()=>isolated.ended);
    expect(isolated.frames).toHaveLength(count);
    await until(()=>trial.engine.bus.listenerCount('social-event')===0&&trial.engine.bus.listenerCount('access-changed')===0);
    expect((await call(trial,trialPort,'/api/session',undefined,cookie)).status).toBe(401);
    expect((await call(daily,dailyPort,'/api/session',undefined,cookie)).status).toBe(200);
    const before=original.frames.length;
    expect((await call(daily,dailyPort,'/api/social/profile',{nickname:'合成原版仍在线'},cookie,a.csrf)).status).toBe(200);
    await until(()=>original.frames.length===before+1);expect(original.ended).toBe(false);
    expect(streams.every(s=>s.frames.every(frame=>frame==='event: refresh\ndata: {}'))).toBe(true);
  }finally{streams.forEach(stream=>stream.close());}
},30_000);
