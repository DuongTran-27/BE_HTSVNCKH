// Kiểm thử Supabase Storage adapter + luồng upload trực tiếp có chữ ký (tới 50 MB, bỏ qua giới hạn 4.5 MB của Vercel).
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createAuthRepo } from '../src/modules/auth/prismaRepo.js';
import { createTopicRepo } from '../src/modules/topics/prismaRepo.js';
import { createMemoryStorage, createSupabaseStorage } from '../src/lib/storage.js';
import { loadEnv } from '../src/config/env.js';
import { fakeHasher, testEnv } from './helpers.js';
import { prisma, S, U, seedBase, mkTopic, as } from './t214-kit.js';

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

describe('createSupabaseStorage – gọi REST API Supabase Storage', () => {
  it('createSignedUploadUrl, verifyUploaded, signedDownloadUrl, destroy hoạt động đúng hợp đồng', async () => {
    const calls = [];
    const fakeFetch = async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body });
      if (url.includes('/object/upload/sign/')) {
        return new Response(JSON.stringify({ url: '/object/upload/sign/nckh-documents/nckh/prod/a.pdf?token=tok1' }), {
          status: 200,
        });
      }
      if (url.includes('/object/authenticated/')) {
        return new Response(PDF.subarray(0, 5), {
          status: 206,
          headers: { 'content-range': `bytes 0-4/${PDF.length}` },
        });
      }
      if (url.includes('/object/sign/')) {
        return new Response(JSON.stringify({ signedURL: '/object/sign/nckh-documents/nckh/prod/a.pdf?token=dl1' }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    };
    const st = createSupabaseStorage({
      url: 'https://demo.supabase.co',
      serviceRoleKey: 's'.repeat(32),
      bucket: 'nckh-documents',
      fetchImpl: fakeFetch,
    });

    const up = await st.createSignedUploadUrl('nckh/prod/a.pdf');
    expect(up.uploadUrl).toBe(
      'https://demo.supabase.co/storage/v1/object/upload/sign/nckh-documents/nckh/prod/a.pdf?token=tok1',
    );

    const meta = await st.verifyUploaded('nckh/prod/a.pdf');
    expect(meta.bytes).toBe(PDF.length);
    expect(meta.head.toString()).toBe('%PDF-');

    const dl = await st.signedDownloadUrl('nckh/prod/a.pdf', {
      expiresAt: new Date(Date.now() + 300_000),
      attachment: true,
      fileName: 'bao-cao.pdf',
    });
    expect(dl).toContain(
      'https://demo.supabase.co/storage/v1/object/sign/nckh-documents/nckh/prod/a.pdf?token=dl1&download=bao-cao.pdf',
    );

    await st.destroy('nckh/prod/a.pdf');
    expect(calls.at(-1).method).toBe('DELETE');
  });

  it('khóa mới sb_secret_... không gửi Authorization Bearer (tránh lỗi JWT), chỉ gửi apikey', async () => {
    const headersSeen = [];
    const st = createSupabaseStorage({
      url: 'https://demo.supabase.co',
      serviceRoleKey: 'sb_secret_example_key_1234567890',
      bucket: 'nckh-documents',
      fetchImpl: async (_url, init) => {
        headersSeen.push(init.headers);
        return new Response(JSON.stringify({ url: '/object/upload/sign/nckh-documents/a.pdf?token=t' }), {
          status: 200,
        });
      },
    });
    await st.createSignedUploadUrl('a.pdf');
    expect(headersSeen[0].apikey).toBe('sb_secret_example_key_1234567890');
    expect(headersSeen[0].Authorization).toBeUndefined();
  });

  it('loadEnv chấp nhận production có SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY mà không cần CLOUDINARY_URL', () => {
    const env = loadEnv({
      NODE_ENV: 'production',
      JWT_ACCESS_SECRET: 'a'.repeat(32),
      ORIGIN_SECRET: 'b'.repeat(32),
      SUPABASE_URL: 'https://demo.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'k'.repeat(32),
    });
    expect(env.SUPABASE_URL).toBe('https://demo.supabase.co');
    expect(env.CLOUDINARY_URL).toBeUndefined();
  });
});

describe('Direct upload: POST /api/topics/:id/documents/upload-url & /confirm', () => {
  beforeAll(() => seedBase({ students: 10 }), 60000);
  beforeEach(() => Object.assign(mem, { failUpload: false, failSign: false, failDestroy: false }));
  afterAll(() => prisma.$disconnect());

  it('luồng thành công: cấp URL ký → file lên kho → confirm lưu DB và gắn directUpload: true ở GET list', async () => {
    const t = await mkTopic('s1', S.round, { status: 'DRAFT' });
    const listBefore = await request(app).get(`/api/topics/${t.id}/documents`).set(as('s1'));
    expect(listBefore.status).toBe(200);
    expect(listBefore.body.directUpload).toBe(true);

    const init = await request(app)
      .post(`/api/topics/${t.id}/documents/upload-url`)
      .set(as('s1'))
      .send({ stage: 'PROPOSAL', fileName: 'bao-cao-lon.pdf', sizeBytes: 20 * 1024 * 1024 });
    expect(init.status).toBe(200);
    expect(init.body).toMatchObject({ direct: true });
    expect(init.body.uploadUrl).toContain('https://supabase.test/');
    expect(init.body.uploadToken).toBeTruthy();

    // Giả lập trình duyệt đã PUT file lên kho lưu trữ
    const match = decodeURIComponent(init.body.uploadUrl.split('/nckh-documents/')[1].split('?')[0]);
    mem.files.set(match, { buffer: PDF, bytes: PDF.length, created_at: new Date().toISOString() });

    const confirmed = await request(app)
      .post(`/api/topics/${t.id}/documents/confirm`)
      .set(as('s1'))
      .send({ uploadToken: init.body.uploadToken });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(201);
    expect(confirmed.body.document).toMatchObject({
      stage: 'PROPOSAL',
      kind: 'FILE',
      version: 1,
      fileName: 'bao-cao-lon.pdf',
      mimeType: 'application/pdf',
      sizeBytes: PDF.length,
    });
  });

  it('biên đúng 50 MB (52.428.800 byte) được phép; 50 MB + 1 byte bị chặn 413 ở cả upload-url và confirm', async () => {
    const FIFTY_MB = 50 * 1024 * 1024;
    const t = await mkTopic('s4', S.round, { status: 'DRAFT' });

    const overInit = await request(app)
      .post(`/api/topics/${t.id}/documents/upload-url`)
      .set(as('s4'))
      .send({ stage: 'PROPOSAL', fileName: 'vuot-1-byte.pdf', sizeBytes: FIFTY_MB + 1 });
    expect(overInit.status).toBe(413);
    expect(overInit.body.error.code).toBe('PAYLOAD_TOO_LARGE');

    const exactInit = await request(app)
      .post(`/api/topics/${t.id}/documents/upload-url`)
      .set(as('s4'))
      .send({ stage: 'PROPOSAL', fileName: 'dung-50mb.pdf', sizeBytes: FIFTY_MB });
    expect(exactInit.status).toBe(200);
    const publicId = decodeURIComponent(exactInit.body.uploadUrl.split('/nckh-documents/')[1].split('?')[0]);

    // Giả lập file thực tế trên Supabase vượt quá 50 MB dù bước đầu khai đúng → confirm phải chặn 413 và xóa file
    mem.files.set(publicId, { buffer: PDF, bytes: FIFTY_MB + 1, created_at: new Date().toISOString() });
    const overConfirm = await request(app)
      .post(`/api/topics/${t.id}/documents/confirm`)
      .set(as('s4'))
      .send({ uploadToken: exactInit.body.uploadToken });
    expect(overConfirm.status).toBe(413);
    expect(overConfirm.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(mem.files.has(publicId)).toBe(false);

    // File thực tế đúng 50 MB → 201 thành công
    mem.files.set(publicId, { buffer: PDF, bytes: FIFTY_MB, created_at: new Date().toISOString() });
    const okConfirm = await request(app)
      .post(`/api/topics/${t.id}/documents/confirm`)
      .set(as('s4'))
      .send({ uploadToken: exactInit.body.uploadToken });
    expect(okConfirm.status).toBe(201);
    expect(okConfirm.body.document.sizeBytes).toBe(FIFTY_MB);
  });

  it('từ chối file > 50 MB (413), file sai magic bytes (400 + xóa file trên kho), và token giả/khác người (400)', async () => {
    const t = await mkTopic('s2', S.round, { status: 'DRAFT' });
    const tooBig = await request(app)
      .post(`/api/topics/${t.id}/documents/upload-url`)
      .set(as('s2'))
      .send({ stage: 'PROPOSAL', fileName: 'huge.pdf', sizeBytes: 51 * 1024 * 1024 });
    expect(tooBig.status).toBe(413);
    expect(tooBig.body.error.code).toBe('PAYLOAD_TOO_LARGE');

    const init = await request(app)
      .post(`/api/topics/${t.id}/documents/upload-url`)
      .set(as('s2'))
      .send({ stage: 'PROPOSAL', fileName: 'fake.pdf', sizeBytes: 100 });
    const publicId = decodeURIComponent(init.body.uploadUrl.split('/nckh-documents/')[1].split('?')[0]);
    mem.files.set(publicId, { buffer: Buffer.from('NOT_A_PDF'), bytes: 9, created_at: new Date().toISOString() });

    // Người khác dùng token này → 400
    const stolen = await request(app)
      .post(`/api/topics/${t.id}/documents/confirm`)
      .set(as('s3'))
      .send({ uploadToken: init.body.uploadToken });
    expect(stolen.status).toBe(400);

    // Chủ token xác nhận file sai nội dung → 400 và xóa file khỏi kho
    const badContent = await request(app)
      .post(`/api/topics/${t.id}/documents/confirm`)
      .set(as('s2'))
      .send({ uploadToken: init.body.uploadToken });
    expect(badContent.status).toBe(400);
    expect(mem.files.has(publicId)).toBe(false);
    expect(U.s2.id).toBeTruthy();
  });
});
