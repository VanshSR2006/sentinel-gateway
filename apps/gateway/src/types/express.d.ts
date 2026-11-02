declare namespace Express {
  export interface Request {
    tenantId?: string;
    isDemoUser?: boolean;
  }
}
