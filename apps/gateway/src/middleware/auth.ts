import { NextFunction, Request, Response } from 'express';
import jwt, { JwtPayload } from 'jsonwebtoken';

const developmentJwtSecret = 'development-only-change-me';

export function getJwtSecret(): string {
  if (process.env.JWT_SECRET) {
    return process.env.JWT_SECRET;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET must be set when NODE_ENV is production');
  }
  return developmentJwtSecret;
}

export function issueTenantToken(tenantId: string): string {
  return jwt.sign({ tenantId }, getJwtSecret(), { expiresIn: '1h' });
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const authorization = req.header('authorization');
  const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined;

  if (!token) {
    res.status(401).json({ error: 'Bearer token is required' });
    return;
  }

  try {
    const payload = jwt.verify(token, getJwtSecret());
    if (typeof payload === 'string' || typeof (payload as JwtPayload).tenantId !== 'string') {
      res.status(401).json({ error: 'Invalid authentication token' });
      return;
    }
    req.tenantId = (payload as JwtPayload).tenantId as string;
    next();
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error verifying JWT:', message);
    res.status(401).json({ error: 'Invalid or expired authentication token' });
  }
}
