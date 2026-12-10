import { get, handleRequest } from './http';
import { registerAuthRoutes } from './routes/auth';
import { registerHomeRoutes } from './routes/home';
import { registerEntryRoutes } from './routes/entry';
import { registerViewRoutes } from './routes/view';
import { registerApprovalRoutes } from './routes/approvals';
import { registerAdminRoutes } from './routes/admin';
import { registerApiRoutes, registerHealthRoute } from './routes/api';

let registered = false;

export function registerRoutes(): void {
  if (registered) return;
  registered = true;
  registerHealthRoute(get);
  registerAuthRoutes();
  registerHomeRoutes();
  registerEntryRoutes();
  registerViewRoutes();
  registerApprovalRoutes();
  registerAdminRoutes();
  registerApiRoutes();
}

export async function handle(req: Request, remoteIp: string | null = null): Promise<Response> {
  registerRoutes();
  return handleRequest(req, remoteIp);
}
