import { rootPhones } from '../../src/core/auth';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import supertest from 'supertest';
import bcrypt from 'bcryptjs';
import type { INestApplication } from '@nestjs/common';
import { createApplication, createServices } from '../../src/application';
import { Integrations } from '../../src/integrations/integrations';
import { SceneCatalog } from '../../src/admin/scenes';
import { canonicalOrigin } from '../../src/admin/tickets';
import { MiniProgramFileService } from '../../src/v2/file-service';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Services } from '../../src/core/contracts';

describe.skipIf(process.env.RUN_INTEGRATION !== '1')('real HTTP + MySQL-compatible database + Redis backend', () => {
  let app: INestApplication, s: Services, request: ReturnType<typeof supertest>;
  const origin = `https://game-http-${randomBytes(16).toString('hex')}.example`;
  let token: string, scene: string;
  let keyDirectory: string;
  beforeAll(async () => {
    if (!['127.0.0.1', 'localhost'].includes(process.env.MYSQL_HOST || '') || process.env.MYSQL_DATABASE !== 'wechat_test') throw new Error('HTTP integration tests require the isolated localhost wechat_test database');
    if (!['127.0.0.1', 'localhost'].includes(process.env.REDIS_HOST || '') || !process.env.REDIS_PORT || process.env.REDIS_URL) throw new Error('HTTP integration tests require an explicitly selected localhost Redis test port without REDIS_URL');
    process.env.NODE_ENV = 'test';
    process.env.ADMIN_AUTH_REDIS_HOST = process.env.REDIS_HOST;
    process.env.ADMIN_AUTH_REDIS_PORT = process.env.REDIS_PORT;
    process.env.ADMIN_AUTH_REDIS_DB = '15';
    process.env.ADMIN_AUTH_ISSUER = origin;
    keyDirectory = mkdtempSync(join(tmpdir(), 'wechat-jwt-http-'));
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    process.env.ADMIN_JWT_KEY = join(keyDirectory, 'private.pem');
    process.env.ADMIN_JWT_PUB_KEY = join(keyDirectory, 'public.pem');
    writeFileSync(process.env.ADMIN_JWT_KEY, keys.privateKey, { mode: 0o600 });
    writeFileSync(process.env.ADMIN_JWT_PUB_KEY, keys.publicKey);
    process.env.ADMIN_PASSWORD_HASH = bcrypt.hashSync('local-test-password', 4);
    process.env.ADMIN_USERNAME = 'admin-test';
    process.env.ADMIN_SCAN_LOGIN_ORIGIN = origin;
    process.env.JWT_SECRET = 'local-test-key-with-at-least-thirty-two-bytes';
    process.env.SWAGGER_USERNAME = 'docs-test';
    process.env.SWAGGER_PASSWORD = 'docs-password';
    s = createServices();
    s.integrations = new Integrations({ appId: 'wx-test-main', appSecret: 'test-only', fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/cgi-bin/stable_token') return Response.json({ access_token: 'test-access', expires_in: 7200 });
      if (path === '/wxa/getwxacodeunlimit') {
        const body = JSON.parse(String(init?.body));
        if (body.page !== 'pages/auth/confirm') throw Error('Unexpected mini program page');
        scene = body.scene;
        return new Response(Uint8Array.from([255, 216, 255, 0, 255, 217]));
      }
      throw Error('Unexpected provider request');
    } });
    s.catalog = new SceneCatalog({ fetch: async () => new Response(JSON.stringify([{ verse_id: 3, name: 'Test scene' }])) });
    app = await createApplication(s);
    await app.listen(0, '127.0.0.1');
    request = supertest(app.getHttpServer());
  });
  async function clearOwnAuthState() {
    if (!s?.adminAuthRedis) return;
    let cursor = '0';
    do {
      const page = await s.adminAuthRedis.command(['SCAN', cursor, 'MATCH', `game:admin:auth:issuer:${createHash('sha256').update(origin).digest('hex')}:*`, 'COUNT', '100']);
      cursor = page[0];
      if (page[1].length) await s.adminAuthRedis.command(['DEL', ...page[1]]);
    } while (cursor !== '0');
  }
  afterAll(async () => { try { await clearOwnAuthState(); } finally { await app?.close(); if (s) await Promise.allSettled([s.db.close(), s.redis.close(), s.adminAuthRedis?.close()]); if (keyDirectory) rmSync(keyDirectory, { recursive: true, force: true }); } });
  beforeEach(async () => {
    await clearOwnAuthState();
    for (const table of ['node_browser_session', 'node_rate_limit', 'admin_scan_login_ticket', 'file_payment_order', 'record', 'manager', 'control', 'setup', 'device', 'player', 'file', 'user']) await s.db.execute(`DELETE FROM \`${table}\``);
    await s.db.insert('user', { id: 1, unionid: 'local-test-owner', openid: 'owner-openid' });
    await s.db.insert('user', { id: 2, unionid: 'local-test-other', openid: 'other-openid' });
    await s.db.insert('device', { id: 1, uuid: 'owned-device', tag: 'owned', version: 1 });
    await s.db.insert('device', { id: 2, uuid: 'other-device', tag: 'other', version: 1 });
    await s.db.insert('control', { user_id: 1, device_id: 1 });
    await s.db.insert('setup', { device_id: 1, title: 'Owned device', scene_id: 3, slogans: ['keep'], pictures: [], thumbs: [] });
    token = s.auth.issue({ id: 1 }, 'v2-user', origin).accessToken;
  });
  async function browser() {
    const agent = supertest.agent(app.getHttpServer());
    const owner = randomBytes(32).toString('hex');
    agent.set('X-Admin-Scan-Owner', owner);
    const session = await agent.get('/admin-api/session').expect(200);
    expect(session.body).toMatchObject({ user: null, authMode: 'jwt' });
    expect(session.headers['set-cookie']).toBeUndefined();
    return { agent, owner };
  }
  async function login() {
    const { agent, owner } = await browser();
    const result = await agent.post('/admin-api/login').send({ username: 'admin-test', password: 'local-test-password' }).expect(200);
    expect(result.body).toMatchObject({ authMode: 'jwt', token: { accessToken: expect.any(String), refreshToken: expect.any(String) } });
    agent.set('Authorization', `Bearer ${result.body.token.accessToken}`);
    return { agent, owner, tokens: result.body.token };
  }
  it('allows root to change access only while the target has a phone bound', async () => {
    const { agent } = await login();
    const change = (id: number, expectedDeviceIds: number[], deviceIds: number[]) =>
      agent.put(`/admin-api/users/${id}/devices`).send({ expectedDeviceIds, deviceIds });
    const lookup = async () => (await agent.post('/admin-api/users/search').send({ search: '2' }).expect(200)).body.items[0];
    for (const tel of [null, '', '  ', '--', '0']) {
      await s.db.execute('UPDATE user SET tel=? WHERE id=2', [tel]);
      expect(await lookup()).toMatchObject({ id: 2, role: 'user', phone: '', deviceIds: [] });
      expect((await change(2, [], [1]).expect(409)).body.message).toContain('绑定手机号');
    }
    expect(await s.db.one('SELECT id FROM control WHERE user_id=2')).toBeNull();
    await s.db.execute('UPDATE user SET tel=? WHERE id=2', ['13900001234']);
    expect((await change(2, [], [2]).expect(200)).body).toMatchObject({ role: 'manager', phone: '139****1234' });
    // A binding lost between opening and saving the dialog must not allow a stale edit.
    await s.db.execute('UPDATE user SET tel=NULL WHERE id=2');
    await change(2, [2], [1]).expect(409);
    await change(2, [2], []).expect(409);
    expect(await lookup()).toMatchObject({ role: 'manager', phone: '', deviceIds: [2] });
    await s.db.execute('UPDATE user SET tel=? WHERE id=2', ['13900001234']);
    expect((await change(2, [2], []).expect(200)).body.role).toBe('user');
  });

  it('searches masked identities and applies device-scoped manager changes atomically', async () => {
    const { agent } = await login();
    const list = '/admin-api/users/search', target = '/admin-api/users/2/devices';
    await request.post(list).send({}).expect(401);
    await request.put(target).send({ deviceIds: [1], expectedDeviceIds: [] }).expect(401);
    await s.db.execute('UPDATE user SET nickname=?,tel=? WHERE id=2', ['测试_账号', '13900001234']);
    await s.db.insert('user', { id: 3, unionid: 'test-root', tel: rootPhones[0] });
    const lookup = await agent.post(list).send({ search: '13900001234', role: 'user' }).expect(200);
    expect(lookup.headers['cache-control']).toBe('no-store');
    expect(lookup.body.items).toEqual([{ id: 2, nickname: '测试_账号', phone: '139****1234', role: 'user', deviceIds: [] }]);
    expect((await agent.post(list).send({ search: '_' }).expect(200)).body.total).toBe(1);
    expect((await agent.post(list).send({ role: 'root' }).expect(200)).body.items.map((u: any) => u.id)).toEqual([3]);
    await agent.put('/admin-api/users/3/devices').send({ expectedDeviceIds: [], deviceIds: [1] }).expect(409);
    await agent.put(target).send({ role: 'root', expectedDeviceIds: [], deviceIds: [1] }).expect(422);
    await agent.put(target).send({ deviceIds: [] }).expect(422);
    await agent.put(target).send({ expectedDeviceIds: [], deviceIds: [1, 1] }).expect(422);
    const assign = (expectedDeviceIds: number[], deviceIds: number[]) => agent.put(target).send({ expectedDeviceIds, deviceIds });
    expect((await assign([], [2, 1]).expect(200)).body).toMatchObject({ role: 'manager', deviceIds: [1,2] });
    expect((await agent.post(list).send({ role: 'manager' }).expect(200)).body.total).toBe(2);
    const headers = { Authorization: 'Bearer ' + s.auth.issue({ id: 2 }, 'v2-user', origin).accessToken };
    const managed = async () => (await request.get('/v2/devices/manage?sort=id').set(headers).expect(200)).body.map((d: any) => d.id);
    expect(await managed()).toEqual([1, 2]);
    await assign([], []).expect(409);
    await assign([1,2], [9999]).expect(409);
    expect(await managed()).toEqual([1,2]);
    expect((await assign([1,2], [2]).expect(200)).body.role).toBe('manager');
    expect(await managed()).toEqual([2]);
    expect((await assign([2], []).expect(200)).body.role).toBe('user');
    expect(await managed()).toEqual([]);
    expect(await s.db.one('SELECT role FROM user WHERE id=2')).toEqual({ role: 'user' });
    expect(await s.db.one('SELECT device_id FROM control WHERE user_id=1')).toEqual({ device_id: 1 });
    const attempts = await Promise.all([assign([], [1]), assign([], [2])]);
    expect(attempts.map(r => r.status).sort()).toEqual([200,409]);
  });

  it('reads the default device type, persists rokid and keeps it when editing other fields', async () => {
    const authorization = `Bearer ${token}`;
    expect((await request.get('/v2/devices/1').set('Authorization', authorization).expect(200)).body.device_type).toBe('ios');
    const changed = await request.patch('/v2/devices/1').set('Authorization', authorization).send({ device_type: 'rokid' }).expect(200);
    expect(changed.body.device_type).toBe('rokid');
    const renamed = await request.patch('/v2/devices/1').set('Authorization', authorization).send({ tag: 'renamed-rokid' }).expect(200);
    expect(renamed.body.device_type).toBe('rokid');
    expect((await request.get('/v2/devices/1').set('Authorization', authorization).expect(200)).body.device_type).toBe('rokid');
    await request.patch('/v2/devices/1').set('Authorization', authorization).send({ device_type: null }).expect(422);
    expect(await s.db.one('SELECT device_type FROM device WHERE id=1')).toEqual({ device_type: 'rokid' });
    const { agent } = await login();
    const devices = await agent.get('/admin-api/devices').expect(200);
    expect(devices.body.find((device: any) => device.id === 1)).toMatchObject({ deviceType: 'rokid' });
    expect(devices.body.find((device: any) => device.id === 2)).toMatchObject({ deviceType: 'ios' });
  });
  it('serves real health and HEAD, OpenAPI, pagination headers and correct missing routes', async () => {
    const health = await request.get('/health').expect(200);
    expect(health.body).toMatchObject({ status: 'healthy', checks: { database: { status: 'up' }, redis: { status: 'up' } } });
    expect((await request.head('/health').expect(200)).text).toBeUndefined();
    await request.get('/swagger/json-schema').expect(401);
    const schema = (await request.get('/swagger/json-schema').auth('docs-test', 'docs-password').expect(200)).body;
    expect(schema).toMatchObject({ openapi: '3.0.0', info: { title: '微信小程序后端 API (v2)', version: '2.0.0' } });
    expect(schema.paths['/v2/applet/refresh'].post).toBeDefined();
    const options = await request.options('/v2/devices').expect(200);
    expect(options.headers.allow).toBe('GET, POST, HEAD, OPTIONS');
    expect((await request.put('/v2/devices').expect(405)).body).toBeNull();
    await request.get('/v2/site/login').expect(404);
    await request.get('/v1/manager/login').expect(404);
    await request.get('/v2/player').expect(404);
    const owned = await request.get('/v2/devices?expand=setup').set('Authorization', `Bearer ${token}`).expect(200);
    expect(owned.headers['x-pagination-total-count']).toBe('1');
    expect(owned.body[0]).toMatchObject({ id: 1, setup: { title: 'Owned device' } });
    await request.get('/v2/devices/2').set('Authorization', `Bearer ${token}`).expect(404);
    await request.delete('/v2/files/1').set('Authorization', `Bearer ${token}`).expect(404);
    await request.get('/swagger').auth('docs-test', 'docs-password').expect(200);
    await request.get('/swagger-ui/swagger-ui-bundle.js').expect(200);
  });
  it('matches the unchanged JWT frontend contract and rotates/revokes credentials across backend instances', async () => {
    const { agent } = await browser();
    await agent.get('/admin-api/devices').expect(401);
    const result = await agent.post('/admin-api/login').send({ username: 'admin-test', password: 'local-test-password' }).expect(200);
    expect(result.body).toMatchObject({ user: { username: 'admin-test', role: 'admin' }, authMode: 'jwt' });
    expect(result.body.csrfToken).toBeUndefined();
    expect(result.headers['set-cookie']).toBeUndefined();
    const pair = result.body.token;
    const other = createServices(), otherApp = await createApplication(other);
    try {
      const second = supertest(otherApp.getHttpServer());
      expect((await second.get('/admin-api/devices').set('Authorization', `Bearer ${pair.accessToken}`).expect(200)).body).toHaveLength(2);
      const refreshed = await second.post('/admin-api/refresh').send({ refreshToken: pair.refreshToken }).expect(200);
      expect(refreshed.body.token.refreshToken).not.toBe(pair.refreshToken);
      expect(refreshed.body.token.refreshExpires).toBe(pair.refreshExpires);
      await agent.post('/admin-api/refresh').send({ refreshToken: pair.refreshToken }).expect(401);
      await agent.post('/admin-api/logout').set('Authorization', `Bearer ${pair.accessToken}`).send({ refreshToken: refreshed.body.token.refreshToken }).expect(200);
      await second.get('/admin-api/devices').set('Authorization', `Bearer ${refreshed.body.token.accessToken}`).expect(401);
      await request.get('/v2/devices').set('Authorization', `Bearer ${refreshed.body.token.accessToken}`).expect(401);
      await request.get('/admin-api/devices').set('Authorization', `Bearer ${token}`).expect(401);
    } finally { await otherApp.close(); await Promise.allSettled([other.db.close(), other.redis.close(), other.adminAuthRedis?.close()]); }
  });
  it('keeps failure counters across rejected login transactions and uses the original 60 second window', async () => {
    const { agent } = await browser();
    for (let i = 0; i < 5; i++) await agent.post('/admin-api/login').send({ username: `bad-${i}`, password: 'incorrect' }).expect(401);
    const limited = await agent.post('/admin-api/login').send({ username: 'admin-test', password: 'local-test-password' }).expect(429);
    expect(Number(limited.headers['retry-after'])).toBeLessThanOrEqual(60);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });
  it('preserves partial configuration fields and rejects objects supplied as arrays', async () => {
    const { agent } = await login();
    const result = await agent.put('/admin-api/devices/1/configuration').send({ title: ' New title ', pictures: [' a ', ''] }).expect(200);
    expect(result.body).toMatchObject({ title: 'New title', pictures: ['a'], slogans: ['keep'], gameId: 3 });
    await agent.put('/admin-api/devices/1/configuration').send({ slogans: {} }).expect(422);
    await agent.put('/admin-api/devices/1/configuration').send([]).expect(422);
  });
  it.each(['configuration', 'game'])('keeps PHP integer validation for raw JSON gameId on %s without writing rejected values', async endpoint => {
    const { agent } = await login();
    const before = await s.db.one('SELECT * FROM setup WHERE device_id=1');
    for (const lexeme of ['3.0', '3e0', '30e-1', '3.0000000000000001']) {
      const rejected = await agent.put(`/admin-api/devices/1/${endpoint}`)
        .set('Content-Type', 'application/json').send(`{"gameId":${lexeme},"title":"Rejected rename"}`).expect(422);
      expect(rejected.body.message).toBe('gameId 必须为有效的游戏编号');
      expect(await s.db.one('SELECT * FROM setup WHERE device_id=1')).toEqual(before);
    }
    const accepted = await agent.put(`/admin-api/devices/1/${endpoint}`)
      .set('Content-Type', 'application/json').send('{"gameId":3}').expect(200);
    expect(accepted.body.gameId).toBe(3);
  });
  it('keeps the persisted setup timestamp when administrators repeat identical configuration', async () => {
    const { agent } = await login();
    const originalTime = '2000-01-01 00:00:00';
    await s.db.execute('UPDATE setup SET updated_at=? WHERE device_id=1', [originalTime]);
    await agent.put('/admin-api/devices/1/configuration').send({ title: ' Owned device ', slogans: [' keep '], pictures: [], thumbs: [] }).expect(200);
    expect((await s.db.one('SELECT updated_at FROM setup WHERE device_id=1'))?.updated_at).toBe(originalTime);
    await agent.put('/admin-api/devices/1/game').send({ gameId: 3 }).expect(200);
    expect((await s.db.one('SELECT updated_at FROM setup WHERE device_id=1'))?.updated_at).toBe(originalTime);
    await agent.put('/admin-api/devices/1/configuration').send({ title: 'Changed device' }).expect(200);
    expect((await s.db.one('SELECT title,updated_at FROM setup WHERE device_id=1'))).toMatchObject({ title: 'Changed device', updated_at: expect.not.stringMatching(/^2000-/) });
  });
  it('normalizes existing associative JSON written by the v2 setup API for administrator reads', async () => {
    const setup = (await s.db.one('SELECT id FROM setup WHERE device_id=1'))!;
    await request.patch(`/v2/setups/${setup.id}`).set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/json').send('{"slogans":{"first":" hello ","second":"world"},"pictures":{"2":" two ","0":"zero"},"thumbs":{"a":" thumb "}}').expect(200);
    const { agent } = await login();
    const devices = await agent.get('/admin-api/devices').expect(200);
    const stored = (await s.db.one('SELECT * FROM setup WHERE device_id=1'))!;
    expect(devices.body.find((device: any) => device.id === 1)).toMatchObject({
      slogans: Object.values(stored.slogans).map(value => String(value).trim()),
      pictures: Object.values(stored.pictures).map(value => String(value).trim()),
      thumbs: ['thumb'],
    });
  });
  it('rejects PHP-invalid JSON lazily after authentication and before configuration writes', async () => {
    const { agent } = await login();
    const before = await s.db.one('SELECT * FROM setup WHERE device_id=1');
    const invalid: Array<[string | Buffer, string]> = [
      ['{"title":"\\ud800"}', 'Single unpaired UTF-16 surrogate in unicode escape'],
      ['{"title":"\\udc00"}', 'Single unpaired UTF-16 surrogate in unicode escape'],
      ['{"title":"\\ud800","title":"valid"}', 'Single unpaired UTF-16 surrogate in unicode escape'],
      ['['.repeat(512) + '0' + ']'.repeat(512), 'Maximum stack depth exceeded'],
      [Buffer.concat([Buffer.from('{"title":"'), Buffer.from([255]), Buffer.from('"}')]), 'Malformed UTF-8 characters, possibly incorrectly encoded'],
    ];
    for (const [raw, reason] of invalid) {
      // Superagent otherwise JSON-serializes Buffer into {type,data}, losing
      // the invalid UTF-8 byte this request is meant to exercise.
      const rejected = await agent.put('/admin-api/devices/1/configuration').set('Content-Type', 'application/json').serialize(data => data).send(raw).expect(400);
      expect(rejected.body.message).toBe(`Invalid JSON data in request body: ${reason}`);
      expect(await s.db.one('SELECT * FROM setup WHERE device_id=1')).toEqual(before);
    }
    await request.put('/admin-api/devices/1/configuration').set('Content-Type', 'application/json').send(invalid[0][0]).expect(401);
  });
  it('casts oversized administrator path IDs like PHP instead of passing Infinity to SQL', async () => {
    const { agent } = await login();
    const id = '9'.repeat(400);
    await agent.get(`/admin-api/devices/${id}/image-previews`).expect(404);
    await agent.put(`/admin-api/devices/${id}/configuration`).send({ title: 'Missing' }).expect(404);
    await agent.delete(`/admin-api/devices/${id}`).expect(404);
  });
  it('keeps overflowing safe JSON out of MySQL instead of silently storing null', async () => {
    const before = (await s.db.one('SELECT * FROM setup WHERE device_id=1'))!;
    const response = await request.patch(`/v2/setups/${before.id}`).set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/json').send('{"slogans":[1e400]}').expect(500);
    expect(response.body).toEqual({ name: 'Exception', message: 'Inf and NaN cannot be JSON encoded', code: 7, type: 'yii\\base\\InvalidArgumentException' });
    expect(await s.db.one('SELECT * FROM setup WHERE device_id=1')).toEqual(before);
  });
  it('preserves JSON scalar types in Yii safe fields including strings that look like JSON', async () => {
    const setup = (await s.db.one('SELECT id FROM setup WHERE device_id=1'))!;
    const values = { slogans: '备注', pictures: '["picture"]', thumbs: '123', shots: false };
    const changed = await request.put(`/v2/setups/${setup.id}`).set('Authorization', `Bearer ${token}`).send(values).expect(200);
    expect(changed.body).toMatchObject(values);
    const read = await request.get(`/v2/setups/${setup.id}`).set('Authorization', `Bearer ${token}`).expect(200);
    expect(read.body).toMatchObject(values);
    const player = await s.db.insert('player', { tel: 'json-scalar-test', info: true });
    expect(player.info).toBe(true);
    await s.db.delete('player', player.id);
  });
  it('lists only current-owned files, keeps the legacy unassigned unionid fallback and blocks arbitrary writes', async () => {
    await s.db.insert('file', { id: 11, key: 'owned-photo', user_id: 1, unionid: 'another-unionid', price: 250 });
    await s.db.insert('file', { id: 12, key: 'legacy-photo', user_id: null, unionid: 'local-test-owner', price: null });
    await s.db.insert('file', { id: 13, key: 'other-photo', user_id: 2, unionid: 'local-test-owner', price: 0 });
    const auth = `Bearer ${token}`;
    const listed = await request.get('/v2/files/list?unionid=local-test-other').set('Authorization', auth).expect(200);
    expect(listed.body.map((row: any) => row.id)).toEqual([12, 11]);
    expect(listed.body[0].price).toBeNull();
    expect(listed.headers['x-pagination-total-count']).toBeUndefined();
    const first = await request.get('/v2/files?per-page=1').set('Authorization', auth).expect(200);
    expect(first.headers['x-pagination-total-count']).toBe('2');
    expect(first.body.map((row: any) => row.id)).toEqual([12]);
    await request.get('/v2/files/13').set('Authorization', auth).expect(404);
    await request.get('/v2/files/12').set('Authorization', auth).expect(200);
    await request.post('/v2/files').set('Authorization', auth).send({ key: 'invented', unlocked: 1 }).expect(404);
    await request.put('/v2/files/11').set('Authorization', auth).send({ unlocked: 1 }).expect(404);
    await request.patch('/v2/files/11').set('Authorization', auth).send({ price: 0 }).expect(404);
    expect(await s.db.one('SELECT unlocked,price FROM file WHERE id=11')).toEqual({ unlocked: 0, price: 250 });
  });
  it('snapshots integer cents at recording time and never changes an existing file price with later setup edits', async () => {
    const recording = 'T' + randomBytes(16).toString('hex'), time = '1';
    const metadata = s.integrations.fileMetadata;
    s.integrations.fileMetadata = async () => ({ type: 'image/jpeg', md5: 'local-file-md5', size: 10, bucket: 'isolated-test' });
    const signed = (value: string) => `time=${time}&hash=${createHash('md5').update(`${recording}${time}${value}buj1aban.c0m`).digest('hex')}`;
    try {
      await s.db.execute('UPDATE setup SET money=250 WHERE device_id=1');
      await request.post(`/v2/server/device?${signed('owned-device')}`).send({ token: recording, uuid: 'owned-device' }).expect(200);
      await request.post(`/v2/applet/refresh?${signed('local-test-owner')}`).set('Authorization', `Bearer ${token}`).send({ token: recording, id: 'local-test-owner' }).expect(200);
      await request.post(`/v2/server/file?${signed('snapshot-photo')}`).send({ token: recording, key: 'snapshot-photo' }).expect(200);
      const file = (await s.db.one('SELECT * FROM file WHERE `key`=?', ['snapshot-photo']))!;
      expect(file).toMatchObject({ price: 250, user_id: 1, unlocked: 0 });
      await s.db.execute('UPDATE setup SET money=500 WHERE device_id=1');
      await request.post(`/v2/server/file?${signed('snapshot-photo')}`).send({ token: recording, key: 'snapshot-photo' }).expect(200);
      expect((await request.get(`/v2/files/${file.id}`).set('Authorization', `Bearer ${token}`).expect(200)).body.price).toBe(250);
    } finally {
      s.integrations.fileMetadata = metadata;
      for (const model of ['report', 'applet', 'recode_file']) await s.redis.remove(model, recording);
    }
  });
  it('reserves immutable case-sensitive file orders atomically before contacting WeChat', async () => {
    const files = new MiniProgramFileService(s.db), user = (await s.db.one('SELECT * FROM user WHERE id=1'))!;
    const one = await s.db.insert('file', { key: 'order-photo-one', user_id: 1, price: 250 });
    const two = await s.db.insert('file', { key: 'order-photo-two', user_id: 1, price: 300 });
    const results = await Promise.allSettled([
      files.reserveOrder('ConcurrentOrder', one, user),
      files.reserveOrder('ConcurrentOrder', two, user),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected').map((result: any) => result.reason.status)).toEqual([409]);
    const saved = (await s.db.one('SELECT * FROM file_payment_order WHERE out_trade_no=?', ['ConcurrentOrder']))!;
    const winner = saved.file_id === one.id ? one : two;
    await files.reserveOrder('ConcurrentOrder', winner, user);
    await files.reserveOrder('concurrentorder', winner, user);
    expect(Number((await s.db.one('SELECT COUNT(*) AS total FROM file_payment_order'))!.total)).toBe(2);
    expect(await files.assertOrderOwner('ConcurrentOrder', user)).toMatchObject({ file_id: winner.id, amount: winner.price });
    await expect(files.assertOrderOwner('ConcurrentOrder', { id: 2 })).rejects.toMatchObject({ status: 403 });
    expect(await s.db.one('SELECT * FROM file_payment_order WHERE out_trade_no=?', ['ConcurrentOrder'])).toEqual(saved);
  });
  it('deletes a device and its current configuration while preserving detached game history', async () => {
    const player = await s.db.insert('player', { tel: 'device-history-player' });
    const record = await s.db.insert('record', { player_id: player.id, device_id: 1, status: 'finish', game: { preserved: true } });
    await s.db.insert('manager', { player_id: player.id, device_id: 1, type: 'staff' });
    const { agent } = await login();
    await request.delete('/admin-api/devices/1').expect(401);
    expect((await agent.delete('/admin-api/devices/1').expect(200)).body).toEqual({ id: 1, deleted: true });
    expect(await s.db.one('SELECT * FROM record WHERE id=?', [record.id])).toEqual({ ...record, device_id: null });
    for (const table of ['setup', 'control', 'manager']) expect(await s.db.one(`SELECT * FROM ${table} WHERE device_id=1`)).toBeNull();
    expect(await s.db.one('SELECT * FROM device WHERE id=1')).toBeNull();
    await agent.delete('/admin-api/devices/1').expect(404);
  });
  it('rolls back detached history and associated rows when device deletion fails', async () => {
    const player = await s.db.insert('player', { tel: 'rollback-history-player' });
    const record = await s.db.insert('record', { player_id: player.id, device_id: 1, status: 'finish', game: { preserved: true } });
    const { agent } = await login();
    const trigger = `test_delete_failure_${randomBytes(8).toString('hex')}`;
    await s.db.execute(`CREATE TRIGGER ${trigger} BEFORE DELETE ON device FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='isolated test failure'`);
    try {
      const result = await agent.delete('/admin-api/devices/1').expect(503);
      expect(JSON.stringify(result.body)).not.toContain('isolated test failure');
      expect(await s.db.one('SELECT * FROM record WHERE id=?', [record.id])).toEqual(record);
      expect(await s.db.one('SELECT id FROM device WHERE id=1')).toEqual({ id: 1 });
      expect(await s.db.one('SELECT device_id FROM setup WHERE device_id=1')).toEqual({ device_id: 1 });
      expect(await s.db.one('SELECT device_id FROM control WHERE device_id=1')).toEqual({ device_id: 1 });
    } finally { await s.db.execute(`DROP TRIGGER ${trigger}`); }
  });
  it('rejects deleting a device with an unfinished game without changing its history', async () => {
    const player = await s.db.insert('player', { tel: 'active-history-player' });
    const record = await s.db.insert('record', { player_id: player.id, device_id: 1, status: 'ready' });
    const { agent } = await login();
    for (const status of ['ready', 'running']) {
      await s.db.execute('UPDATE record SET status=? WHERE id=?', [status, record.id]);
      await agent.delete('/admin-api/devices/1').expect(409);
      expect(await s.db.one('SELECT id,device_id,status FROM record WHERE id=?', [record.id])).toEqual({ id: record.id, device_id: 1, status });
      expect(await s.db.one('SELECT id FROM device WHERE id=1')).toEqual({ id: 1 });
    }
  });
  it('closes a game record whose safe JSON field holds a scalar without decoding it twice', async () => {
    await s.db.execute('DELETE FROM player WHERE tel=?', ['close-scalar-manager']);
    const player = await s.db.insert('player', { tel: 'close-scalar-manager', recharge: 100, cost: 10 });
    await s.db.insert('manager', { player_id: player.id, type: 'staff' });
    const shop = await s.db.insert('shop', { price: 10, rate: 80 });
    await s.db.update('device', 1, { shop_id: shop.id });
    await s.db.insert('operation', { shop_id: shop.id, pool: 8, income: 2, turnover: 10 });
    const record = await s.db.insert('record', { player_id: player.id, device_id: 1, game: '备注' });
    const playerToken = s.auth.issue(player, 'v1-player', origin).accessToken;
    try {
      const response = await request.post('/v1/system/close-record').set('Authorization', `Bearer ${playerToken}`).send({ recordId: record.id }).expect(200);
      expect(response.body.player.cost).toBe(0);
      expect(await s.db.one('SELECT * FROM record WHERE id=?', [record.id])).toBeNull();
    } finally { await s.db.delete('player', player.id); await s.db.delete('shop', shop.id); }
  });
  it('returns Yii validation errors instead of SQL failures for malformed foreign keys', async () => {
    const player = await s.db.insert('player', { tel: 'validation-player' });
    const auth = `Bearer ${s.auth.issue(player, 'v1-player', origin).accessToken}`;
    const award = await request.post('/v1/award').set('Authorization', auth).send({ shop_id: [] }).expect(422);
    expect(award.body).toContainEqual(expect.objectContaining({ field: 'shop_id' }));
    const record = await request.post('/v1/record').set('Authorization', auth).send({ player_id: player.id, device_id: [] }).expect(422);
    expect(record.body).toContainEqual(expect.objectContaining({ field: 'device_id' }));
  });
  it('bridges a WeChat approval to an owner-bound single-use JWT login with live device scope', async () => {
    const { agent } = await browser();
    const ticket = (await agent.post('/admin-api/scan-login/tickets').expect(200)).body;
    const path = `/admin-api/scan-login/tickets/${ticket.ticketId}`;
    expect(scene).toMatch(/^[a-f0-9]{32}$/);
    expect(ticket).toEqual({ ticketId: expect.stringMatching(/^[a-f0-9]{32}$/), origin, expiresAt: expect.any(String),
      confirmationCode: expect.stringMatching(/^\d{6}$/), qrImage: 'data:image/jpeg;base64,/9j/AP/Z' });
    expect(JSON.stringify(ticket)).not.toContain(scene);
    const row = await s.db.one('SELECT * FROM admin_scan_login_ticket WHERE id=?', [ticket.ticketId]);
    expect(JSON.stringify(row)).not.toContain(scene);
    const headers = { Authorization: `Bearer ${token}` };
    const decision = { scene, confirmationCode: ticket.confirmationCode, approved: true };
    await request.post('/v2/web-login/confirm').set(headers).send(decision).expect(409);
    await request.post(`/v2/web-login/tickets/${ticket.ticketId}/approve`).set(headers).send({ secret: 'a'.repeat(64) }).expect(410);
    const scan = await request.post('/v2/web-login/scan').set(headers).send({ scene }).expect(200);
    expect(scan.headers['cache-control']).toBe('no-store');
    expect(scan.body.data).toEqual({ status: 'scanned', origin, confirmationCode: ticket.confirmationCode, expiresAt: ticket.expiresAt });
    expect((await request.post('/v2/web-login/scan').set(headers).send({ scene }).expect(200)).body.data).toEqual(scan.body.data);
    expect((await agent.get(path).expect(200)).body).toEqual({ status: 'scanned', expiresAt: ticket.expiresAt });
    await agent.post(path + '/consume').expect(409);
    const approval = await request.post('/v2/web-login/confirm').set(headers).send(decision).expect(200);
    expect(approval.headers['cache-control']).toBe('no-store');
    expect(approval.body).toEqual({ success: true, message: '已确认管理后台登录', data: { status: 'approved', expiresAt: ticket.expiresAt } });
    await request.post('/v2/web-login/confirm').set(headers).send(decision).expect(409);
    expect((await agent.get('/admin-api/session')).body.user).toBeNull();
    const other = await browser();
    await other.agent.get(`/admin-api/scan-login/tickets/${ticket.ticketId}`).expect(404);
    await other.agent.post(path + '/consume').expect(404);
    const consumed = await agent.post(path + '/consume').expect(200);
    expect(consumed.body.user).toEqual({ username: 'wechat:1', role: 'device_manager' });
    expect(consumed.body.authMode).toBe('jwt');
    agent.set('Authorization', `Bearer ${consumed.body.token.accessToken}`);
    await agent.post('/admin-api/users/search').send({}).expect(403);
    await agent.put('/admin-api/users/1/devices').send({ expectedDeviceIds: [1], deviceIds: [2] }).expect(403);
    await agent.delete('/admin-api/devices/1').expect(403);
    await agent.post(`/admin-api/scan-login/tickets/${ticket.ticketId}/consume`).expect(409);
    expect((await agent.get('/admin-api/devices')).body.map((row: any) => row.id)).toEqual([1]);
    await agent.put('/admin-api/devices/2/configuration').send({ title: 'forbidden' }).expect(404);
    await s.db.execute('DELETE FROM control WHERE user_id=1');
    await agent.get('/admin-api/devices').expect(403);
  });
  it('binds a scan to the first authorized user, checks digits and roles, and honours mobile cancellation', async () => {
    const { agent } = await browser();
    const ticket = (await agent.post('/admin-api/scan-login/tickets').expect(200)).body;
    const path = `/admin-api/scan-login/tickets/${ticket.ticketId}`;
    const manager = `Bearer ${token}`, other = `Bearer ${s.auth.issue({ id: 2 }, 'v2-user', origin).accessToken}`;
    const scan = (auth: string) => request.post('/v2/web-login/scan').set('Authorization', auth).send({ scene });
    const confirm = (auth: string, approved: unknown, confirmationCode = ticket.confirmationCode) =>
      request.post('/v2/web-login/confirm').set('Authorization', auth).send({ scene, approved, confirmationCode });
    await request.post('/v2/web-login/scan').send({scene}).expect(401);
    await scan(other).expect(403);
    await scan(manager).expect(200);
    await s.db.insert('control', { user_id: 2, device_id: 2 });
    await scan(other).expect(409);
    await confirm(other, true).expect(409);
    await confirm(other, false).expect(409);
    await confirm(manager, 'false').expect(422);
    await confirm(manager, true, '12345').expect(422);
    await confirm(manager, true, ticket.confirmationCode === '000000' ? '999999' : '000000').expect(409);
    await s.db.execute('DELETE FROM control WHERE user_id=1');
    await confirm(manager, true).expect(403);
    await s.db.insert('control', { user_id: 1, device_id: 1 });
    expect((await confirm(manager, false).expect(200)).body.data.status).toBe('cancelled');
    expect((await agent.get(path).expect(200)).body.status).toBe('cancelled');
    await confirm(manager, true).expect(409);
    await agent.post(path + '/consume').expect(409);
  });
  it('resolves competing phone decisions once and invalidates a scanned ticket on refresh', async () => {
    const { agent } = await browser();
    const headers = { Authorization: `Bearer ${token}` };
    const create = async () => (await agent.post('/admin-api/scan-login/tickets').expect(200)).body;
    const old = await create();
    await request.post('/v2/web-login/scan').set(headers).send({ scene }).expect(200);
    const stale = { scene, approved: true, confirmationCode: old.confirmationCode };
    const ticket = await create();
    await request.post('/v2/web-login/confirm').set(headers).send(stale).expect(409);
    await request.post('/v2/web-login/scan').set(headers).send({ scene }).expect(200);
    const results = await Promise.all([true, false].map(approved => request.post('/v2/web-login/confirm')
      .set(headers).send({ scene, approved, confirmationCode: ticket.confirmationCode })));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const path = `/admin-api/scan-login/tickets/${ticket.ticketId}`;
    expect((await agent.get(path).expect(200)).body.status).toBe(results.find(r => r.status === 200)!.body.data.status);
    await agent.post(path + '/cancel').expect(200);
    await agent.post(path + '/consume').expect(409);
  });
  it('rejects expired scanned tickets, invalid scenes and browser ticket IDs on the phone', async () => {
    const { agent } = await browser();
    const ticket = (await agent.post('/admin-api/scan-login/tickets').expect(200)).body;
    const headers = { Authorization: `Bearer ${token}` };
    await request.post('/v2/web-login/scan').set(headers).send({ scene: 'invalid' }).expect(422);
    await request.post('/v2/web-login/scan').set(headers).send({ scene: ticket.ticketId }).expect(404);
    await request.post('/v2/web-login/scan').set(headers).send({ scene }).expect(200);
    await s.db.execute('UPDATE admin_scan_login_ticket SET expires_at=1 WHERE id=?', [ticket.ticketId]);
    expect((await agent.get(`/admin-api/scan-login/tickets/${ticket.ticketId}`).expect(200)).body.status).toBe('expired');
    await agent.post(`/admin-api/scan-login/tickets/${ticket.ticketId}/consume`).expect(410);
    await request.post('/v2/web-login/confirm').set(headers).send({ scene, approved: true, confirmationCode: ticket.confirmationCode }).expect(410);
    expect(canonicalOrigin('https://game.test:443')).toBeNull();
  });
  it('stores legacy Redis hashes and list keys that Yii2 can read', async () => {
    const value = 'A' + 'b'.repeat(32);
    await s.redis.save('report', { token: value, status: 'ready', created_at: 1 });
    expect(await s.redis.find('report', value)).toMatchObject({ token: value, status: 'ready', created_at: '1' });
    expect(await s.redis.all('report')).toContainEqual(expect.objectContaining({ token: value }));
    await s.redis.remove('report', value);
    expect(await s.redis.find('report', value)).toBeNull();
  });
  it('shares diagnostic records across backend instances and masks credentials', async () => {
    const deviceToken = 'T' + 'a'.repeat(32), time = '1', uuid = 'shared-log-device';
    const hash = createHash('md5').update(`${deviceToken}${time}${uuid}buj1aban.c0m`).digest('hex');
    await request.post(`/v2/server/device?time=${time}&hash=${hash}`).set('Authorization', 'Bearer private-test-token').send({ token: deviceToken, uuid, status: 'ready' }).expect(200);
    const other = createServices();
    const otherApp = await createApplication(other);
    try {
      const result = await supertest(otherApp.getHttpServer()).get('/v1/helper/print').expect(200);
      expect(result.body).toMatchObject({ action: 'device', isGet: false, post: { uuid }, headers: { authorization: ['[redacted]'] } });
    } finally { await otherApp.close(); await Promise.allSettled([other.db.close(), other.redis.close()]); await s.redis.remove('report', deviceToken); }
  });
  it('preserves concurrent authenticated configuration writes without exhausting the pool', async () => {
    const { agent } = await login();
    const results = await Promise.all(Array.from({ length: 12 }, () => agent.put('/admin-api/devices/1/configuration').send({ title: 'Concurrent name' })));
    expect(results.map(response => response.status)).toEqual(Array(12).fill(200));
    expect(await s.db.one('SELECT title FROM setup WHERE device_id=1')).toEqual({ title: 'Concurrent name' });
  }, 15000);
});
