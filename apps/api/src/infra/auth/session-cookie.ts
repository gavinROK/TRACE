import type { Response } from "express";

export const SESSION_COOKIE_OPTIONS = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
};

/** The one way a session reaches a browser: an HttpOnly cookie, never a response body. */
export function setSessionCookie(res: Response, name: string, token: string, expiresAt: Date): void {
  res.cookie(name, token, { ...SESSION_COOKIE_OPTIONS, expires: expiresAt });
}
