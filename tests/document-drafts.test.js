// Bản nháp tài liệu: lưu file/link nháp, sửa, tải xem thử, xóa nháp (xóa luôn kho), nộp chính thức, phân quyền & đồng thời.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createAuthRepo } from '../src/modules/auth/prismaRepo.js';
import { createTopicRepo } from '../src/modules/topics/prismaRepo.js';
import { createMemoryStorage } from '../src/lib/storage.js';
import { runCleanup } from '../scripts/cleanup-orphans.js';
import { fakeHasher, testEnv } from './helpers.js';
import { prisma, S, U, seedBase, mkTopic, as, day } from './t214-kit.js';

const mem = createMemoryStorage({ directUpload: true });
const app = createApp({
  env: testEnv,
  logger: undefined,
  authRepo: createAuthRepo(prisma),
  hasher: fakeHasher,
  topicRepo: createTopicRepo(prisma),
  storage: mem,
});
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\n%%EOF');

let n = 0;
const mk = async (status = 'DRAFT') => {
  const leader = `s${++n}`;
  const member = `s${++n}`;
  const t = await mkTopic(leader, S.round, { status });
  await prisma.topicMember.create({ data: { topicId: t.id, userId: U[member].id, role: 'MEMBER' } });
  if (status !== 'DRAFT') await prisma.advising.create({ data: { topicId: t.id, lecturerId: U.lecA.id } });
  return { t, leader, member };
};
const mkMilestone = (t, o = {}) =>
  prisma.milestone.create({
    data: {
      topicId: t.id,
      order: 1,
      name: 'Giữa kỳ',
      output: 'Báo cáo',
      dueAt: new Date(Date.now() + day),
      createdById: U.lecA.id,
      ...o,
    },
  });

beforeAll(() => seedBase({ students: 40 }), 60000);
beforeEach(() => Object.assign(mem, { failUpload: false, failSign: false, failDestroy: false, tamper: null }));
afterAll(() => prisma.$disconnect());

describe('Bản nháp tài liệu – lưu, xem, sửa, tải xem thử, xóa, nộp chính thức', () => {
  it('nhóm lưu nháp multipart/directUpload/link không tạo Document và không báo GVHD; thành viên khác trong nhóm sửa & nộp chính thức được', async () => {
    const { t, leader, member } = await mk('IN_PROGRESS');
    const ms = await mkMilestone(t);

    // 1. Lưu nháp via directUpload (Supabase Storage flow)
    const init = await request(app)
      .post(`/api/topics/${t.id}/documents/upload-url`)
      .set(as(leader))
      .send({ stage: 'MIDTERM', milestoneId: ms.id, fileName: 'nhap-bao-cao.pdf', sizeBytes: PDF.length });
    expect(init.status).toBe(200);
    const publicId = decodeURIComponent(init.body.uploadUrl.split('/nckh-documents/')[1].split('?')[0]);
    mem.files.set(publicId, { buffer: PDF, bytes: PDF.length, created_at: new Date().toISOString() });

    const saved = await request(app)
      .post(`/api/topics/${t.id}/document-drafts/confirm`)
      .set(as(leader))
      .send({ uploadToken: init.body.uploadToken });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const draftId = saved.body.draft.id;
    expect(saved.body.draft).toMatchObject({
      stage: 'MIDTERM',
      milestoneId: ms.id,
      kind: 'FILE',
      fileName: 'nhap-bao-cao.pdf',
    });

    // Chưa nộp chính thức → Document = 0, chưa gửi thông báo GVHD
    expect(await prisma.document.count({ where: { topicId: t.id } })).toBe(0);
    expect(
      await prisma.notification.count({ where: { link: `/de-tai/${t.id}/tai-lieu`, type: 'DOCUMENT_SUBMITTED' } }),
    ).toBe(0);

    // 2. Thành viên khác trong nhóm đọc được danh sách nháp, tải xem thử, sửa tên hiển thị, rồi bấm Nộp chính thức
    const listed = await request(app).get(`/api/topics/${t.id}/document-drafts`).set(as(member));
    expect(listed.status).toBe(200);
    expect(listed.body.items).toHaveLength(1);

    const dl = await request(app).post(`/api/document-drafts/${draftId}/download-url`).set(as(member)).send({});
    expect(dl.status).toBe(200);
    expect(dl.body.url).toContain(encodeURIComponent(publicId));

    const patched = await request(app)
      .patch(`/api/document-drafts/${draftId}`)
      .set(as(member))
      .send({ title: 'bao-cao-chinh-thuc' });
    expect(patched.status).toBe(200);
    expect(patched.body.draft.fileName).toBe('bao-cao-chinh-thuc.pdf');

    const submitted = await request(app).post(`/api/document-drafts/${draftId}/submit`).set(as(member)).send({});
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
    expect(submitted.body.document).toMatchObject({ version: 1, fileName: 'bao-cao-chinh-thuc.pdf', isLatest: true });
    expect(await prisma.documentDraft.count({ where: { id: draftId } })).toBe(0);
    expect(await prisma.document.count({ where: { topicId: t.id } })).toBe(1);
    expect(
      await prisma.notification.count({ where: { link: `/de-tai/${t.id}/tai-lieu`, type: 'DOCUMENT_SUBMITTED' } }),
    ).toBe(1);
  });

  it('xóa nháp xóa bản ghi DB và xóa file trên kho lưu trữ; sửa và xóa nháp link', async () => {
    const { t, leader, member } = await mk('DRAFT');
    const up = await request(app)
      .post(`/api/topics/${t.id}/document-drafts`)
      .set(as(leader))
      .field('stage', 'PROPOSAL')
      .attach('file', PDF, 'nhap.pdf');
    expect(up.status).toBe(201);
    const draftId = up.body.draft.id;
    const row = await prisma.documentDraft.findUnique({ where: { id: draftId } });
    expect(mem.files.has(row.publicId)).toBe(true);

    const del = await request(app).delete(`/api/document-drafts/${draftId}`).set(as(member));
    expect(del.status).toBe(204);
    expect(await prisma.documentDraft.count({ where: { id: draftId } })).toBe(0);
    expect(mem.files.has(row.publicId)).toBe(false);

    const lnk = await request(app)
      .post(`/api/topics/${t.id}/document-drafts/links`)
      .set(as(leader))
      .send({ stage: 'PROPOSAL', title: 'Link cũ', url: 'https://github.com/a/b' });
    expect(lnk.status).toBe(201);
    const upd = await request(app)
      .patch(`/api/document-drafts/${lnk.body.draft.id}`)
      .set(as(member))
      .send({ title: 'Link mới', url: 'https://github.com/a/c' });
    expect(upd.status).toBe(200);
    expect(upd.body.draft).toMatchObject({ fileName: 'Link mới', externalUrl: 'https://github.com/a/c' });
  });

  it('phân quyền 403: GVHD, cán bộ, ADMIN, SV ngoài nhóm không xem/tạo/sửa/xóa/nộp nháp; hai lần nộp đồng thời chỉ một thành công', async () => {
    const { t, leader, member } = await mk('DRAFT');
    const created = await request(app)
      .post(`/api/topics/${t.id}/document-drafts/links`)
      .set(as(leader))
      .send({ stage: 'PROPOSAL', title: 'Nháp A', url: 'https://github.com/x/y' });
    const draftId = created.body.draft.id;

    for (const who of ['lecA', 'staff1', 'admin', 's40']) {
      expect((await request(app).get(`/api/topics/${t.id}/document-drafts`).set(as(who))).status, who).toBe(403);
      expect(
        (await request(app).patch(`/api/document-drafts/${draftId}`).set(as(who)).send({ title: 'X' })).status,
        who,
      ).toBe(403);
      expect((await request(app).delete(`/api/document-drafts/${draftId}`).set(as(who))).status, who).toBe(403);
      expect(
        (await request(app).post(`/api/document-drafts/${draftId}/submit`).set(as(who)).send({})).status,
        who,
      ).toBe(403);
    }

    const [r1, r2] = await Promise.all([
      request(app).post(`/api/document-drafts/${draftId}/submit`).set(as(leader)).send({}),
      request(app).post(`/api/document-drafts/${draftId}/submit`).set(as(member)).send({}),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([201, 404]);
    expect(await prisma.document.count({ where: { topicId: t.id } })).toBe(1);
  });

  it('cleanup-orphans giữ lại file đang nằm trong DocumentDraft', async () => {
    const { t, leader } = await mk('DRAFT');
    const up = await request(app)
      .post(`/api/topics/${t.id}/document-drafts`)
      .set(as(leader))
      .field('stage', 'PROPOSAL')
      .attach('file', PDF, 'giu-lai.pdf');
    expect(up.status).toBe(201);
    const row = await prisma.documentDraft.findUnique({ where: { id: up.body.draft.id } });
    // Giả lập file cũ > 24h trong kho giả
    mem.files.set(row.publicId, {
      buffer: PDF,
      bytes: PDF.length,
      created_at: new Date(Date.now() - 3 * day).toISOString(),
    });
    const res = await runCleanup({
      prisma,
      storage: mem,
      folder: 'nckh/test',
      apply: true,
      maxDelete: 10,
      log: () => {},
    });
    expect(res.storageOrphans.map((f) => f.publicId)).not.toContain(row.publicId);
    expect(mem.files.has(row.publicId)).toBe(true);
  });
});
