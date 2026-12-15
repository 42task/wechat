import type { Context, Handler, Services } from '../core/contracts';
import type { ApiRouter } from '../core/router';
import { ApiError } from '../core/errors';
import { UserAccess } from './user-access';
import { AdminDevices } from './devices';
import { ScanTickets } from './tickets';
import { AdminAuth } from './auth';
import { AdminTokens } from './tokens';
import { AdminTokenStore } from './token-store';
import { AdminImagePreviews } from './image-previews';
import { copyPhpMetadata, phpInt } from '../core/php';

export function registerAdmin(router: ApiRouter, s: Services): void {
  const tokens = new AdminTokens(new AdminTokenStore(s.adminAuthRedis ?? s.redis));
  const auth = new AdminAuth(s.db, tokens), tickets = new ScanTickets(s, auth), devices = new AdminDevices(s);
  const previews = new AdminImagePreviews(devices, s.integrations);
  const route = (method: string, path: string, operation: Handler) => router.add(method, path, ctx => { ctx.res.setHeader('Cache-Control', 'no-store'); return operation(ctx); });
  const requireUser = async (ctx: Context) => { if (!await auth.user(ctx)) throw new ApiError(401, '请先登录管理后台'); };
  route('GET', '/admin-api/session', async ctx => ({ user: await auth.user(ctx), scanLoginEnabled: tickets.enabled(), authMode: 'jwt' }));
  route('POST', '/admin-api/login', ctx => auth.login(ctx, () => tickets.cancelCurrent(ctx)));
  route('POST', '/admin-api/refresh', ctx => auth.refresh(ctx.body.refreshToken));
  route('POST', '/admin-api/logout', ctx => auth.logout(ctx, () => tickets.cancelCurrent(ctx)));
  const access = new UserAccess(s.db);
  const requireRoot = async (ctx: Context) => {
    const actor = await auth.user(ctx);
    if (!actor) throw new ApiError(401, '请先登录管理后台');
    if (actor.role !== 'admin') throw new ApiError(403, '仅平台管理员可管理用户身份');
    return actor;
  };
  // Keep phone searches out of URLs and proxy access logs.
  route('POST', '/admin-api/users/search', async ctx => {
    await requireRoot(ctx);
    return access.search(ctx.body);
  });
  route('PUT', '/admin-api/users/:id/devices', async ctx => {
    const actor = await requireRoot(ctx);
    if (!ctx.req.is('application/json')) throw new ApiError(422, '请使用 JSON 提交设备列表');
    return access.assign(actor.username, ctx.params.id, ctx.req.body);
  });
  route('GET', '/admin-api/devices', async ctx => { await requireUser(ctx); return devices.list(await auth.scope(ctx)); });
  route('GET', '/admin-api/devices/:id/image-previews', async ctx => { await requireUser(ctx); return { previews: await previews.get(phpInt(ctx.params.id), await auth.scope(ctx)) }; });
  route('DELETE', '/admin-api/devices/:id', async ctx => { await requireUser(ctx); return devices.deleteDevice(phpInt(ctx.params.id), await auth.scope(ctx)); });
  route('GET', '/admin-api/games', async ctx => { await requireUser(ctx); return s.catalog.getGames(); });
  route('PUT', '/admin-api/devices/:id/game', async ctx => { await requireUser(ctx); const body = ctx.body; return devices.update(phpInt(ctx.params.id), copyPhpMetadata(body, { gameId: body.gameId }), await auth.scope(ctx)); });
  route('PUT', '/admin-api/devices/:id/configuration', async ctx => { await requireUser(ctx); return devices.update(phpInt(ctx.params.id), ctx.body, await auth.scope(ctx)); });
  route('POST', '/admin-api/scan-login/tickets', ctx => tickets.create(ctx));
  route('GET', '/admin-api/scan-login/tickets/:id', ctx => tickets.status(ctx));
  route('POST', '/admin-api/scan-login/tickets/:id/cancel', ctx => tickets.cancel(ctx));
  route('POST', '/admin-api/scan-login/tickets/:id/consume', ctx => tickets.consume(ctx));
  route('POST', '/v2/web-login/scan', async ctx => {
    const user = await s.auth.bearer(ctx, 'v2-user');
    return { success: true, message: '请核对电脑上的六位确认码', data: await tickets.scan(ctx, user) };
  });
  route('POST', '/v2/web-login/confirm', async ctx => {
    const user = await s.auth.bearer(ctx, 'v2-user');
    const data = await tickets.confirm(ctx, user);
    return { success: true, message: data.status === 'approved' ? '已确认管理后台登录' : '已取消登录', data };
  });
  route('POST', '/v2/web-login/tickets/:id/approve', async ctx => {
    await s.auth.bearer(ctx, 'v2-user');
    throw new ApiError(410, '登录方式已更新，请刷新电脑页面并重新扫描小程序码');
  });
}
