// Admins see everyone who has signed in (or been added), and their roles.
import { api, json, fail, userList } from '@/lib/server';

export const GET = api(async (_req, { me }) => {
  if (!me.isAdmin) return fail(403, 'Admins only');
  return json(200, { users: await userList() });
});
