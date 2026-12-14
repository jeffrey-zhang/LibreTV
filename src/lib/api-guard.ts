import { NextResponse } from 'next/server';
import { isAuthDisabled, isPasswordConfigured, sessionFromCookieHeader } from './auth';

/** API Route 共享守卫：未配置密码返回 503，未登录返回 401 */
export function guardRequest(req: Request): NextResponse | null {
  if (!isPasswordConfigured()) {
    return NextResponse.json(
      { error: '服务器未设置 PASSWORD 环境变量' },
      { status: 503 }
    );
  }
  if (!sessionFromCookieHeader(req.headers.get('cookie'))) {
    return NextResponse.json({ error: '未登录' }, { status: 401 });
  }
  return null;
}

/**
 * 写操作守卫（增删源等会改动服务端配置的接口）。
 *
 * 与 guardRequest 的差别只有一处：**既没密码也没开 DISABLE_AUTH 的裸部署放行**。
 * guardRequest 在这种情形下返回 503，会让裸部署的写操作彻底不可用；而裸部署本来就
 * 是「能打开就能用」的形态，加个源不该要求先配密码。
 *
 * 语义：
 *   DISABLE_AUTH=1        → 放行（当前本机部署形态）
 *   未配置 PASSWORD       → 放行（裸部署）
 *   有会话 cookie         → 放行
 *   配置了 PASSWORD 且无会话 → 401
 *
 * ⚠️ 安全提示（README 有醒目段落）：对公网暴露且无密码的部署，任何访问者都能改源。
 * 请二选一：设 PASSWORD（写操作需登录），或设 SOURCES_LOCKED=1（源只读）。
 */
export function guardWrite(req: Request): NextResponse | null {
  if (isAuthDisabled()) return null;
  if (!isPasswordConfigured()) return null;
  if (sessionFromCookieHeader(req.headers.get('cookie'))) return null;
  return NextResponse.json({ error: '未登录' }, { status: 401 });
}

export function jsonError(message: string, status: number): NextResponse {
  return NextResponse.json({ error: message }, { status });
}
