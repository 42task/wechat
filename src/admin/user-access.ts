import { rootPhones } from '../core/auth';
import type { Row } from '../core/contracts';
import type { Database } from '../core/database';
import { ApiError } from '../core/errors';

function ids(input: unknown): number[] {
  if (!Array.isArray(input) || input.some(id => !Number.isSafeInteger(id) || id <= 0)
    || new Set(input).size !== input.length) throw new ApiError(422, '请选择有效且不重复的设备');
  return [...input].sort((a, b) => a - b);
}

// WeChat's bind-phone endpoint stores the verified number in user.tel.
// Treat empty values and legacy placeholders as unbound in both reads and writes.
function boundPhone(user: Row): string {
  const tel = typeof user.tel === 'string' ? user.tel.trim() : '';
  return /^\+?\d+$/.test(tel) && /[1-9]/.test(tel) ? tel : '';
}

function entry(user: Row, deviceIds: number[]) {
  const tel = boundPhone(user);
  return {
    id: user.id, nickname: user.nickname || '',
    phone: tel ? (tel.length >= 8 ? tel.slice(0, 3) + '****' + tel.slice(-4) : '****') : '',
    role: rootPhones.includes(user.tel) ? 'root' : deviceIds.length ? 'manager' : 'user',
    deviceIds,
  };
}

export class UserAccess {
  constructor(private readonly db: Database) {}

  async search(input: Row) {
    const { search = '', page = 1, role = 'all' } = input;
    if (typeof search !== 'string' || search.length > 100 || !Number.isSafeInteger(page) || page < 1
      || !['all', 'manager', 'user', 'root'].includes(role)) throw new ApiError(422, '用户筛选条件无效');
    const pageSize = 20;
    const filters: string[] = [], args: unknown[] = [];
    if (role !== 'all') {
      filters.push(`(CASE WHEN u.tel IN (?) THEN 'root'
        WHEN EXISTS (SELECT 1 FROM control c WHERE c.user_id=u.id) THEN 'manager' ELSE 'user' END)=?`);
      args.push(rootPhones, role);
    }
    const term = search.trim();
    if (term) {
      const like = '%' + term.replace(/[!%_]/g, '!$&') + '%';
      filters.push("(u.nickname LIKE ? ESCAPE '!' OR u.tel LIKE ? ESCAPE '!' OR u.id=?)");
      args.push(like, like, /^[1-9]\d{0,9}$/.test(term) ? Number(term) : 0);
    }
    const where = filters.length ? ' WHERE ' + filters.join(' AND ') : '';
    const total = Number((await this.db.one('SELECT COUNT(*) AS total FROM user u' + where, args))?.total ?? 0);
    const current = Math.min(page, Math.max(1, Math.ceil(total / pageSize)));
    const users = await this.db.query('SELECT u.id,u.nickname,u.tel FROM user u' + where + ' ORDER BY u.id DESC LIMIT ? OFFSET ?',
      [...args, pageSize, (current - 1) * pageSize]);
    const links = users.length ? await this.db.query('SELECT DISTINCT user_id,device_id FROM control WHERE user_id IN (?) ORDER BY device_id',
      [users.map(user => user.id)]) : [];
    const items = users.map(user => entry(user, links.filter(link => link.user_id === user.id).map(link => link.device_id)));
    return { items, total, page: current, pageSize };
  }

  async assign(actor: string, id: string, body: Row) {
    if (!/^[1-9]\d{0,9}$/.test(id) || !body || Object.keys(body).some(key => !['deviceIds', 'expectedDeviceIds'].includes(key))) {
      throw new ApiError(422, '仅可修改用户关联的设备');
    }
    const requested = ids(body.deviceIds), expected = ids(body.expectedDeviceIds);
    const result = await this.db.transaction(async db => {
      const target = await db.one('SELECT id,nickname,tel FROM user WHERE id=? FOR UPDATE', [Number(id)]);
      if (!target) throw new ApiError(404, '未找到该用户');
      if (rootPhones.includes(target.tel)) throw new ApiError(409, '平台管理员身份受保护');
      if (!boundPhone(target)) throw new ApiError(409, '该用户尚未绑定手机号，请先在小程序「我的」中绑定手机号，再刷新名单。');
      const links = await db.query('SELECT device_id FROM control WHERE user_id=? ORDER BY device_id FOR UPDATE', [target.id]);
      const current = [...new Set(links.map(row => row.device_id))];
      if (current.length !== expected.length || current.some((n, i) => n !== expected[i])) {
        throw new ApiError(409, '该用户的授权已变更，请刷新名单后重新选择');
      }
      const before = new Set(expected), after = new Set(requested);
      const added = requested.filter(n => !before.has(n));
      const removed = expected.filter(n => !after.has(n));
      if (added.length) {
        const devices = await db.query('SELECT id FROM device WHERE id IN (?) FOR UPDATE', [added]);
        if (devices.length !== added.length) throw new ApiError(409, '设备列表已变更，请刷新后重试');
        await db.execute('INSERT INTO control (user_id,device_id) VALUES ?', [added.map(n => [target.id, n])]);
      }
      if (removed.length) await db.execute('DELETE FROM control WHERE user_id=? AND device_id IN (?)', [target.id, removed]);
      const user = entry(target, requested);
      await db.execute('UPDATE user SET role=? WHERE id=?', [user.role, target.id]);
      return { user, added, removed };
    });
    console.info('Admin device access updated', { actor, userId: result.user.id, added: result.added, removed: result.removed });
    return result.user;
  }
}
