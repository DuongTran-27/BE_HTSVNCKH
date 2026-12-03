// Bộ chuyển đổi kho file (API_GD45 §5.8). Interface:
//   upload(buffer, { publicId }) -> { public_id, bytes, type, resource_type }
//   destroy(publicId) · signedDownloadUrl(publicId, { expiresAt: Date, attachment }) -> string
//   list({ prefix, cursor }) -> { resources: [{ public_id, bytes, created_at }], next_cursor }
// Bản thật bọc SDK `cloudinary` v2 (tiêm vào để test mock được); bản giả trong bộ nhớ dùng cho dev/test.

export const defaultStorageFolder = (env = process.env) => env.CLOUDINARY_FOLDER || `nckh/${env.NODE_ENV || 'development'}`;

export const UPLOAD_TIMEOUT_MS = 30000;

export function createCloudinaryStorage({ cloudinary }) {
  return {
    upload: (buffer, { publicId }) =>
      new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
          { resource_type: 'raw', type: 'authenticated', public_id: publicId, overwrite: false, timeout: UPLOAD_TIMEOUT_MS },
          (err, result) => (err ? reject(err) : resolve(result)),
        );
        stream.end(buffer);
      }),
    destroy: (publicId) => cloudinary.uploader.destroy(publicId, { resource_type: 'raw', type: 'authenticated', invalidate: true }),
    // private_download_url: URL có chữ ký + expires_at (hết hạn thật); attachment buộc trình duyệt tải về (M2 review T199).
    // Cấm dùng URL giao hàng .../authenticated/s--sig--/... vì chữ ký không hết hạn.
    signedDownloadUrl: (publicId, { expiresAt, attachment = true }) =>
      cloudinary.utils.private_download_url(publicId, '', {
        resource_type: 'raw', type: 'authenticated', expires_at: Math.floor(expiresAt.getTime() / 1000), attachment,
      }),
    list: async ({ prefix, cursor }) => {
      const r = await cloudinary.api.resources({ resource_type: 'raw', type: 'authenticated', prefix, max_results: 500, ...(cursor && { next_cursor: cursor }) });
      return { resources: r.resources.map((x) => ({ public_id: x.public_id, bytes: x.bytes, created_at: x.created_at })), next_cursor: r.next_cursor ?? null };
    },
  };
}

// Bản Supabase Storage (Private Bucket + Signed Upload/Download URL, hỗ trợ file tới 50 MB bỏ qua giới hạn 4.5 MB của Vercel).
// Không thêm SDK ngoài: gọi trực tiếp REST API chuẩn của Supabase Storage qua fetch tích hợp sẵn của Node 22/24.
export function createSupabaseStorage({ url, serviceRoleKey, bucket = 'nckh-documents', fetchImpl = fetch }) {
  const base = url.replace(/\/+$/, '');
  const encBucket = encodeURIComponent(bucket);
  const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');
  // Khóa legacy service_role là JWT (3 phần ngăn bởi dấu chấm) dùng cả Bearer + apikey; khóa mới sb_secret_... chỉ dùng header apikey.
  const isJwt = serviceRoleKey.split('.').length === 3;
  const auth = isJwt ? { Authorization: `Bearer ${serviceRoleKey}`, apikey: serviceRoleKey } : { apikey: serviceRoleKey };
  const check = async (res, label) => {
    if (res.ok) return res;
    const text = await res.text().catch(() => '');
    throw new Error(`Supabase Storage ${label} HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
  };
  return {
    async upload(buffer, { publicId }) {
      const res = await fetchImpl(`${base}/storage/v1/object/${encBucket}/${encPath(publicId)}`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/octet-stream', 'x-upsert': 'false' },
        body: buffer,
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      });
      await check(res, 'upload');
      return { public_id: publicId, bytes: buffer.length, type: 'authenticated', resource_type: 'raw' };
    },
    async createSignedUploadUrl(publicId) {
      const res = await fetchImpl(`${base}/storage/v1/object/upload/sign/${encBucket}/${encPath(publicId)}`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(15000),
      });
      const data = await (await check(res, 'sign-upload')).json();
      if (!data?.url) throw new Error('Supabase Storage không trả url tải lên');
      return { uploadUrl: `${base}/storage/v1${data.url}` };
    },
    // Đọc đúng 5 byte đầu bằng Range để vừa xác minh file tồn tại + lấy tổng dung lượng + kiểm magic bytes
    async verifyUploaded(publicId) {
      const res = await fetchImpl(`${base}/storage/v1/object/authenticated/${encBucket}/${encPath(publicId)}`, {
        method: 'GET',
        headers: { ...auth, Range: 'bytes=0-4' },
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 404 || res.status === 400) return null;
      await check(res, 'verify');
      const head = Buffer.from(await res.arrayBuffer());
      const cr = res.headers.get('content-range');
      const m = cr && /\/(\d+)$/.exec(cr);
      const bytes = m ? Number(m[1]) : Number(res.headers.get('content-length') ?? head.length);
      return { bytes, head };
    },
    async destroy(publicId) {
      const res = await fetchImpl(`${base}/storage/v1/object/${encBucket}`, {
        method: 'DELETE',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefixes: [publicId] }),
        signal: AbortSignal.timeout(15000),
      });
      await check(res, 'destroy');
      return { result: 'ok' };
    },
    async signedDownloadUrl(publicId, { expiresAt, attachment = true, fileName }) {
      const expiresIn = Math.max(1, Math.ceil((expiresAt.getTime() - Date.now()) / 1000));
      const res = await fetchImpl(`${base}/storage/v1/object/sign/${encBucket}/${encPath(publicId)}`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expiresIn }),
        signal: AbortSignal.timeout(15000),
      });
      const data = await (await check(res, 'sign-download')).json();
      if (!data?.signedURL) throw new Error('Supabase Storage không trả signedURL');
      const dl = attachment ? `&download=${encodeURIComponent(fileName || '')}` : '';
      return `${base}/storage/v1${data.signedURL}${dl}`;
    },
    async list({ prefix, cursor }) {
      const offset = cursor ? Number(cursor) : 0;
      const limit = 100;
      const res = await fetchImpl(`${base}/storage/v1/object/list/${encBucket}`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefix: prefix ?? '', limit, offset }),
        signal: AbortSignal.timeout(15000),
      });
      const rows = await (await check(res, 'list')).json();
      const resources = (Array.isArray(rows) ? rows : []).filter((x) => x.id).map((x) => ({
        public_id: prefix ? `${prefix.replace(/\/$/, '')}/${x.name}` : x.name,
        bytes: x.metadata?.size ?? 0,
        created_at: x.created_at ?? null,
      }));
      return { resources, next_cursor: rows.length === limit ? String(offset + limit) : null };
    },
  };
}

// Bản giả: lưu trong Map, đếm lần gọi, giả lỗi. Không có mạng, không có bí mật.
export function createMemoryStorage({ now = () => new Date(), directUpload = false } = {}) {
  const files = new Map();
  const calls = { upload: 0, destroy: 0, sign: 0, list: 0, signUpload: 0, verify: 0 };
  const s = {
    files, calls, signed: [],
    failUpload: false, failSign: false, failDestroy: false,
    tamper: null, // (result) => result: giả response upload sai (kiểm bước xác minh)
    async upload(buffer, { publicId }) {
      calls.upload += 1;
      if (s.failUpload) throw new Error('storage down');
      if (files.has(publicId)) throw new Error('đã tồn tại (overwrite=false)');
      files.set(publicId, { buffer, bytes: buffer.length, created_at: now().toISOString() });
      const r = { public_id: publicId, bytes: buffer.length, type: 'authenticated', resource_type: 'raw' };
      return s.tamper ? s.tamper(r) : r;
    },
    ...(directUpload && {
      async createSignedUploadUrl(publicId) {
        calls.signUpload += 1;
        if (s.failUpload) throw new Error('storage down');
        return { uploadUrl: `https://supabase.test/storage/v1/object/upload/sign/nckh-documents/${encodeURIComponent(publicId)}?token=fake` };
      },
      async verifyUploaded(publicId) {
        calls.verify += 1;
        if (s.failUpload) throw new Error('storage down');
        const f = files.get(publicId);
        if (!f) return null;
        return { bytes: f.bytes, head: f.buffer.subarray(0, 5) };
      },
    }),
    async destroy(publicId) {
      calls.destroy += 1;
      if (s.failDestroy) throw new Error('storage down');
      files.delete(publicId);
      return { result: 'ok' };
    },
    signedDownloadUrl(publicId, { expiresAt, attachment = true }) {
      calls.sign += 1;
      if (s.failSign) throw new Error('storage down');
      const url = `https://api.cloudinary.test/v1_1/demo/raw/download?public_id=${encodeURIComponent(publicId)}&type=authenticated&expires_at=${Math.floor(expiresAt.getTime() / 1000)}${attachment ? '&attachment=true' : ''}&signature=fake`;
      s.signed.push(url);
      return url;
    },
    async list({ prefix, cursor }) {
      calls.list += 1;
      const all = [...files].filter(([id]) => id.startsWith(prefix ?? '')).sort(([a], [b]) => (a < b ? -1 : 1));
      const start = cursor ? Number(cursor) : 0;
      const page = all.slice(start, start + 2); // trang nhỏ để test phân trang
      return {
        resources: page.map(([id, f]) => ({ public_id: id, bytes: f.bytes, created_at: f.created_at })),
        next_cursor: start + 2 < all.length ? String(start + 2) : null,
      };
    },
  };
  return s;
}
