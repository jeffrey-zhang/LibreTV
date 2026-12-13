import type { NextResponse } from 'next/server';
import { guardRequest } from './api-guard';

/**
 * TVBox 专用鉴权：电视上没有登录流程，取不到 cookie，所以允许用 t 参数带口令
 * （配置里的接口地址写成 http://IP:8080/api/tvbox/cms?t=口令）。
 * 口令取 TVBOX_TOKEN，未设置时退回 PASSWORD；都没有设置时按普通守卫处理。
 */
export function tvboxGuard(req: Request): NextResponse | null {
  try {
    const token = new URL(req.url).searchParams.get('t');
    const expected = process.env.TVBOX_TOKEN || process.env.PASSWORD || '';
    if (token && expected && token === expected) return null;
  } catch { /* 忽略 */ }
  return guardRequest(req);
}

/** 下发地址里要不要带口令（设置了口令才带） */
export function tvboxTokenQuery(): string {
  const token = process.env.TVBOX_TOKEN || process.env.PASSWORD || '';
  return token ? `&t=${encodeURIComponent(token)}` : '';
}
