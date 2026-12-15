import { createHmac, randomBytes } from 'node:crypto';
import type { Context, Row, Services } from '../core/contracts';
import { ApiError } from '../core/errors';
import { equal, sha256, throttle } from './sessions';
import { AdminAuth } from './auth';

export function canonicalOrigin(value = process.env.ADMIN_SCAN_LOGIN_ORIGIN || ''): string | null {
  if (typeof value !== 'string' || value.length > 255 || !/^https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::[1-9][0-9]{0,4})?$/.test(value)) return null;
  try { const url = new URL(value); return url.origin === value ? value : null; } catch { return null; }
}

/** QR owners are supplied by the existing Vue client's X-Admin-Scan-Owner. */
export class ScanTickets {
  constructor(private readonly s: Services, private readonly auth: AdminAuth) {}
  enabled(): boolean { return canonicalOrigin() !== null && this.s.integrations.adminLoginCodeEnabled(); }
  private origin(): string { const origin = canonicalOrigin(); if (!origin) throw new ApiError(503, '扫码登录尚未配置', undefined, 'HttpException'); return origin; }
  private now(): number { return Math.floor(Date.now() / 1000); }
  private owner(ctx: Context, required = true): string | null {
    const proof = ctx.req.headers['x-admin-scan-owner'];
    if (typeof proof === 'string' && /^[a-f0-9]{64}$/.test(proof)) return sha256(proof);
    if (required) throw new ApiError(400, '扫码浏览器凭据无效', undefined, 'HttpException');
    return null;
  }
  private async database<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) { if (error instanceof ApiError) throw error; throw new ApiError(503, '扫码登录暂时不可用，请稍后重试', undefined, 'HttpException'); }
  }
  private async ticket(id: string): Promise<Row> {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new ApiError(404, '二维码不存在', undefined, 'HttpException');
    await this.s.db.execute("UPDATE admin_scan_login_ticket SET status='expired' WHERE id=? AND status IN ('pending','scanned','approved') AND expires_at<=?", [id, this.now()]);
    // A concurrent phone decision can commit after the role lookup opened a
    // repeatable-read snapshot. Always check the current row before proceeding.
    const row = await this.s.db.one('SELECT * FROM admin_scan_login_ticket WHERE id=? FOR UPDATE', [id]);
    if (!row) throw new ApiError(404, '二维码不存在', undefined, 'HttpException');
    return row;
  }
  private owned(row: Row, ownerHash: string): void { if (!equal(row.owner_hash, ownerHash)) throw new ApiError(404, '二维码不存在', undefined, 'HttpException'); }
  private audience(row: Row): void { const origin = canonicalOrigin(); if (!origin || !equal(row.audience, origin)) throw new ApiError(403, '二维码目标环境不匹配', undefined, 'HttpException'); }
  private requireState(row: Row, expected: string): void {
    if (row.status === 'expired') throw new ApiError(410, '二维码已过期，请刷新', undefined, 'HttpException');
    if (row.status !== expected) throw new ApiError(409, '二维码未确认、已使用或已取消', undefined, 'HttpException');
  }
  private state(row: Row): Row { return { status: row.status, expiresAt: new Date(Number(row.expires_at) * 1000).toISOString().replace('.000Z', '+00:00') }; }
  async cancelCurrent(ctx: Context): Promise<void> {
    const ownerHash = this.owner(ctx, false), origin = canonicalOrigin();
    if (!ownerHash || !origin) return;
    await this.auth.tokens.store.withOwnerLock(ownerHash, () => this.database(() => this.s.db.transaction(async db => {
      await db.execute("UPDATE admin_scan_login_ticket SET status='cancelled' WHERE owner_hash=? AND audience=? AND status IN ('pending','scanned','approved') AND expires_at>?", [ownerHash, origin, this.now()]);
      await this.auth.tokens.store.assertOwnerLock(ownerHash);
    })));
  }
  async create(ctx: Context): Promise<Row> {
    const origin = this.origin(), ownerHash = this.owner(ctx)!;
    if (!this.enabled()) throw new ApiError(503, '微信小程序码尚未配置');
    await throttle(this.s.db, ctx, `scan:create:${ctx.req.ip ?? 'unknown'}`, 15, 60);
    // Only the mini program receives the opaque scene. Its digest doubles as an
    // indexed lookup key and a version check against legacy custom QR tickets.
    const scene = randomBytes(16).toString('hex');
    const digest = sha256(scene);
    const id = digest.slice(0, 32);
    // No database transaction or Redis lease while waiting on WeChat.
    const qrImage = await this.s.integrations.adminLoginCode(scene);
    const now = this.now();
    await this.auth.tokens.store.withOwnerLock(ownerHash, () => this.database(() => this.s.db.transaction(async db => {
      await db.execute("UPDATE admin_scan_login_ticket SET status='cancelled' WHERE owner_hash=? AND audience=? AND status IN ('pending','scanned','approved') AND expires_at>?", [ownerHash, origin, now]);
      await db.execute('DELETE FROM admin_scan_login_ticket WHERE expires_at<=?', [now - 86400]);
      await db.execute("UPDATE admin_scan_login_ticket SET status='expired' WHERE status IN ('pending','scanned','approved') AND expires_at<=?", [now]);
      await db.insert('admin_scan_login_ticket', { id, secret_hash: digest, owner_hash: ownerHash, audience: origin, status: 'pending', created_at: now, expires_at: now + 300 });
      await this.auth.tokens.store.assertOwnerLock(ownerHash);
    })));
    return { ticketId: id, qrImage, origin, confirmationCode: this.code(digest, ownerHash),
      expiresAt: new Date((now + 300) * 1000).toISOString().replace('.000Z', '+00:00') };
  }
  // Bind the six digits to both parties without storing the code or
  // making it derivable from the scene alone. All nodes use the same row.
  private code(digest: string, ownerHash: string): string {
    const bytes = createHmac('sha256', ownerHash).update(digest).digest();
    return String(bytes.readUIntBE(0, 6) % 1_000_000).padStart(6, '0');
  }
  async status(ctx: Context): Promise<Row> {
    const ownerHash = this.owner(ctx)!;
    return this.database(async () => { const row = await this.ticket(ctx.params.id); this.owned(row, ownerHash); this.audience(row); return this.state(row); });
  }
  private async mobileTicket(ctx: Context, user: Row, action: 'scan' | 'confirm', operation: (row: Row) => Promise<Row>): Promise<Row> {
    this.origin();
    const { scene } = ctx.body;
    if (typeof scene !== 'string' || !/^[a-f0-9]{32}$/.test(scene)) throw new ApiError(422, '小程序码无效，请重新扫码');
    await throttle(this.s.db, ctx, `scan:${action}:${user.id}:${ctx.req.ip ?? 'unknown'}`, 30, 60);
    const digest = sha256(scene);
    return this.database(() => this.s.db.transaction(async () => {
      await this.auth.requireWechatUser(Number(user.id));
      const row = await this.ticket(digest.slice(0, 32));
      this.audience(row);
      if (!equal(row.secret_hash, digest)) throw new ApiError(403, '无效的扫码登录凭据');
      if (row.status === 'scanned' && Number(row.approved_user_id) !== Number(user.id)) {
        throw new ApiError(409, '已由其他微信账号扫码，请刷新小程序码');
      }
      return operation(row);
    }));
  }
  async scan(ctx: Context, user: Row): Promise<Row> {
    return this.mobileTicket(ctx, user, 'scan', async row => {
      if (row.status !== 'scanned') {
        this.requireState(row, 'pending');
        // Reserve the user slot on scan. Only status=approved with approved_at
        // set may be consumed. Reopening the page as the same user is safe.
        const changed = await this.s.db.execute(
          "UPDATE admin_scan_login_ticket SET status='scanned',approved_user_id=? WHERE id=? AND status='pending' AND audience=? AND expires_at>?",
          [user.id, row.id, this.origin(), this.now()]);
        if (changed.affectedRows !== 1) throw new ApiError(409, '小程序码状态已变化，请刷新');
      }
      return { ...this.state(row), status: 'scanned', origin: row.audience, confirmationCode: this.code(row.secret_hash, row.owner_hash) };
    });
  }
  async confirm(ctx: Context, user: Row): Promise<Row> {
    const { approved, confirmationCode } = ctx.body;
    if (typeof approved !== 'boolean' || typeof confirmationCode !== 'string' || !/^\d{6}$/.test(confirmationCode)) {
      throw new ApiError(422, '请选择确认或取消，并核对六位确认码');
    }
    return this.mobileTicket(ctx, user, 'confirm', async row => {
      this.requireState(row, 'scanned');
      if (!equal(this.code(row.secret_hash, row.owner_hash), confirmationCode)) throw new ApiError(409, '确认码不一致，请重新扫码');
      const now = this.now(), status = approved ? 'approved' : 'cancelled';
      const changed = await this.s.db.execute(
        "UPDATE admin_scan_login_ticket SET status=?,approved_at=? WHERE id=? AND status='scanned' AND approved_user_id=? AND audience=? AND expires_at>?",
        [status, approved ? now : null, row.id, user.id, this.origin(), now]);
      if (changed.affectedRows !== 1) throw new ApiError(409, '小程序码状态已变化，请刷新');
      return { ...this.state(row), status };
    });
  }
  async consume(ctx: Context): Promise<Row> {
    this.origin();
    const ownerHash = this.owner(ctx)!;
    const userId = await this.auth.tokens.store.withOwnerLock(ownerHash, () => this.database(() => this.s.db.transaction(async db => {
      const row = await this.ticket(ctx.params.id);
      this.owned(row, ownerHash); this.audience(row); this.requireState(row, 'approved');
      if (!row.approved_at || !equal(row.id, row.secret_hash.slice(0, 32))) throw new ApiError(410, '登录方式已更新，请重新扫码');
      const userId = Number(row.approved_user_id); await this.auth.requireWechatUser(userId);
      const now = this.now();
      const changed = await db.execute("UPDATE admin_scan_login_ticket SET status='consumed',consumed_at=? WHERE id=? AND status='approved' AND owner_hash=? AND audience=? AND approved_user_id=? AND expires_at>?", [now, row.id, ownerHash, this.origin(), userId, now]);
      if (changed.affectedRows !== 1) throw new ApiError(409, '二维码已使用或已过期', undefined, 'HttpException');
      await this.auth.tokens.store.assertOwnerLock(ownerHash);
      return userId;
    })));
    return this.auth.loginWechat(userId, () => this.cancelCurrent(ctx));
  }
  async cancel(ctx: Context): Promise<Row> {
    const ownerHash = this.owner(ctx)!;
    return this.auth.tokens.store.withOwnerLock(ownerHash, () => this.database(() => this.s.db.transaction(async db => {
      const row = await this.ticket(ctx.params.id); this.owned(row, ownerHash); this.audience(row);
      await db.execute("UPDATE admin_scan_login_ticket SET status='cancelled' WHERE id=? AND owner_hash=? AND audience=? AND status IN ('pending','scanned','approved')", [row.id, ownerHash, this.origin()]);
      const result = this.state(await this.ticket(ctx.params.id));
      await this.auth.tokens.store.assertOwnerLock(ownerHash);
      return result;
    })));
  }
}
