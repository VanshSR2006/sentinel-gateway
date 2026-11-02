import { NextFunction, Request, Response } from 'express';
import jwt, { JwtPayload } from 'jsonwebtoken';
import { pool } from '../config/db';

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

export function issueTenantToken(tenantId: string, name?: string, isDemoUser?: boolean): string {
  return jwt.sign({ tenantId, name, isDemoUser: Boolean(isDemoUser) }, getJwtSecret(), { expiresIn: '2h' });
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
    req.isDemoUser = Boolean((payload as JwtPayload).isDemoUser);
    next();
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Error verifying JWT:', message);
    res.status(401).json({ error: 'Invalid or expired authentication token' });
  }
}

export function requireOperator(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, () => {
    if (req.isDemoUser) {
      res.status(403).json({ error: 'Operator authorization is forbidden for guest demo users' });
      return;
    }

    const tenantId = req.tenantId;
    if (!tenantId) {
      res.status(401).json({ error: 'Invalid authentication token' });
      return;
    }

    void (async () => {
      try {
        const result = await pool.query(
          'SELECT is_operator FROM tenants WHERE id = $1',
          [tenantId]
        );
        if (result.rows.length === 0 || result.rows[0].is_operator !== true) {
          res.status(403).json({ error: 'Operator authorization is required' });
          return;
        }
        next();
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('Error verifying operator authorization:', message);
        res.status(500).json({ error: 'Unable to verify operator authorization' });
      }
    })();
  });
}
