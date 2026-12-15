import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Integrations } from '../src/integrations/integrations';

const scene = '0123456789abcdef'.repeat(2);
const credentials = { appId: 'wx-test', appSecret: 'private-app-secret' };
const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'));
const jpeg = Uint8Array.from([255, 216, 255, 224, 0, 255, 217]);
const token = (n = 1) => Response.json({ access_token: 'test/token+' + n, expires_in: 7200 });

describe('WeChat mini program code for administrator login', () => {
  beforeEach(() => { vi.stubEnv('ADMIN_LOGIN_ENV_VERSION', undefined); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('uses the primary program, fixed confirmation page and content verified from bytes', async () => {
    vi.stubEnv('RENTAL_WECHAT_APP_ID', 'wx-rental');
    vi.stubEnv('RENTAL_WECHAT_APP_SECRET', 'rental-private');
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(token())
      .mockResolvedValueOnce(new Response(png, { headers: { 'Content-Type': 'image/jpeg' } }))
      .mockResolvedValueOnce(new Response(jpeg, { headers: { 'Content-Type': 'image/png' } }))
      .mockResolvedValueOnce(new Response(png));
    const service = new Integrations({ ...credentials, fetch });
    for (const [i, env] of ['release', 'trial', 'develop'].entries()) {
      if (i) vi.stubEnv('ADMIN_LOGIN_ENV_VERSION', env);
      expect(service.adminLoginCodeEnabled()).toBe(true);
      const content = i === 1 ? jpeg : png;
      expect(await service.adminLoginCode(scene)).toBe(`data:image/${i === 1 ? 'jpeg' : 'png'};base64,${Buffer.from(content).toString('base64')}`);
      const [url, init] = fetch.mock.calls[i + 1];
      expect(url).toBe('https://api.weixin.qq.com/wxa/getwxacodeunlimit?access_token=test%2Ftoken%2B1');
      expect(init).toMatchObject({ redirect: 'error', method: 'POST', headers: { 'Content-Type': 'application/json' } });
      expect(JSON.parse(String(init?.body))).toEqual({
        scene, env_version: env, check_path: env === 'release', page: 'pages/auth/confirm', width: 430, is_hyaline: false,
      });
    }
    expect(fetch.mock.calls[0][0]).toBe('https://api.weixin.qq.com/cgi-bin/stable_token');
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
      appid: credentials.appId, secret: credentials.appSecret, grant_type: 'client_credential', force_refresh: false,
    });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('refuses missing credentials, invalid versions and malformed scenes before any network request', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubEnv('RENTAL_WECHAT_APP_ID', 'wx-rental');
    vi.stubEnv('RENTAL_WECHAT_APP_SECRET', 'rental-private');
    for (const option of [{ appId: '' }, { appSecret: ' ' }]) {
      const service = new Integrations({ ...credentials, ...option, fetch });
      expect(service.adminLoginCodeEnabled()).toBe(false);
      await expect(service.adminLoginCode(scene)).rejects.toMatchObject({ status: 503 });
    }
    const service = new Integrations({ ...credentials, fetch });
    for (const invalid of ['', scene.slice(1), scene + '0', scene.toUpperCase(), 'https://c.4mr.cn', { toString: () => scene }]) {
      await expect(service.adminLoginCode(invalid as string)).rejects.toMatchObject({ status: 422 });
    }
    vi.stubEnv('ADMIN_LOGIN_ENV_VERSION', 'preview');
    expect(service.adminLoginCodeEnabled()).toBe(false);
    await expect(service.adminLoginCode(scene)).rejects.toMatchObject({ status: 503 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('shares the pending stable token with the primary phone API, refreshing a rejected token once', async () => {
    let tokens = 0, codes = 0;
    const service = new Integrations({ ...credentials, fetch: async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/stable_token')) return token(++tokens);
      if (url.pathname.endsWith('/getuserphonenumber')) return Response.json({ phone_info: { countryCode: '86' } });
      codes++;
      return url.searchParams.get('access_token') === 'test/token+1'
        ? Response.json({ errcode: 42001, errmsg: 'private rejected token' }) : new Response(png);
    } });
    const [code, phone] = await Promise.all([service.adminLoginCode(scene), service.phone('test')]);
    expect(phone).toEqual({ countryCode: '86' });
    expect(code).toMatch(/^data:image\/png;base64,/);
    expect(await service.adminLoginCode(scene)).toBe(code);
    expect({ tokens, codes }).toEqual({ tokens: 2, codes: 3 });
  });

  it('clears twice-rejected tokens and only retries once per request', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(token()).mockResolvedValueOnce(Response.json({ errcode: 40014 }))
      .mockResolvedValueOnce(token(2)).mockResolvedValueOnce(Response.json({ errcode: 40001 }))
      .mockResolvedValueOnce(token(3)).mockResolvedValueOnce(new Response(png));
    const service = new Integrations({ ...credentials, fetch });
    await expect(service.adminLoginCode(scene)).rejects.toMatchObject({ status: 503 });
    expect(fetch).toHaveBeenCalledTimes(4);
    await expect(service.adminLoginCode(scene)).resolves.toMatch(/^data:image\/png;base64,/);
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it('never exposes provider details or presents JSON, truncated or unsuccessful replies as images', async () => {
    const secret = 'private-app-secret';
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ errcode: 40125, errmsg: secret }))
      .mockResolvedValueOnce(token())
      .mockResolvedValueOnce(Response.json({ errcode: 41030, errmsg: secret }))
      .mockResolvedValueOnce(Response.json({ errcode: 48001, errmsg: secret }))
      .mockRejectedValueOnce(new Error(secret))
      .mockResolvedValueOnce(Response.json({ errcode: 45009, errmsg: secret }))
      .mockResolvedValueOnce(new Response(png, { status: 503 }))
      .mockResolvedValueOnce(new Response(png.slice(0, 8)))
      .mockResolvedValueOnce(new Response(jpeg.slice(0, -1)))
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(new Response(new ReadableStream({ start(stream) { stream.error(new Error(secret)); } })));
    const service = new Integrations({ ...credentials, fetch });
    for (const status of [503, 503, 503, 503, 502, 502, 502, 502, 502, 502]) {
      await expect(service.adminLoginCode(scene)).rejects.toMatchObject({
        status, message: expect.not.stringMatching(/private|test\/token|access_token/),
      });
    }
  });

  it.each([false, true])('cancels oversized image streams (declared length %s)', async declared => {
    const cancel = vi.fn();
    const stream = new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(600 * 1024)); }, cancel });
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(token())
      .mockResolvedValueOnce(new Response(stream, { headers: declared ? { 'Content-Length': '1048577' } : {} }));
    await expect(new Integrations({ ...credentials, fetch }).adminLoginCode(scene)).rejects.toMatchObject({ status: 502 });
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
