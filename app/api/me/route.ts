import { api, json } from '@/lib/server';

export const GET = api(async (_req, { me }) =>
  json(200, { email: me.email, role: me.role, admin: me.isAdmin, editor: me.canEdit }));
