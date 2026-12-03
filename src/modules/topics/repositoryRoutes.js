import { emptyBodySchema, idSchema, repositoryQuerySchema } from '@nckh/shared';
import { validate } from '../../middlewares/validate.js';
import { notFound } from '../../lib/errors.js';
import { businessRouter } from '../../lib/router.js';
import { createLimiter } from '../../middlewares/rateLimit.js';
import { createRepositoryService } from './repositoryService.js';

// /api/repository – mọi vai trò đã đăng nhập kể cả ADMIN (G3).
export const repositoryRouter = ({ repo, guard, storage, now, logger }) => {
  const svc = createRepositoryService({ repo, storage, now, logger });
  const r = businessRouter(guard);
  const dlLimiter = createLimiter({ windowMs: 15 * 60e3, limit: 60, keyBy: 'user' });
  r.get('/', validate(repositoryQuerySchema, 'query'), async (req, res) => res.json(await svc.list(req.validated)));
  r.get('/:code', async (req, res) => {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(req.params.code)) throw notFound();
    res.json(await svc.get(req.params.code));
  });
  r.post('/:code/documents/:docId/download-url', dlLimiter, validate(emptyBodySchema), async (req, res) => {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(req.params.code) || !idSchema.safeParse(req.params.docId).success) throw notFound();
    res.set('Cache-Control', 'no-store');
    res.json(await svc.downloadUrl(req.user, req.params.code, req.params.docId, req.ip));
  });
  return r;
};
