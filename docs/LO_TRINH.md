# Lộ trình triển khai

Mỗi giai đoạn kết thúc bằng: code chạy được, test đạt, cập nhật mục "Đã xong" dưới đây.

| GĐ | Nội dung | FR | Trạng thái |
|---|---|---|---|
| 1 | Nền tảng: cấu trúc repo, schema CSDL, xác thực, phân quyền, luồng trạng thái, kiểm tra tương tự, CSV | FR01, FR06 (lõi), FR15 (trigger), FR25 (lõi) | **Đã xong** |
| 2 | API nghiệp vụ: danh mục, đợt, tài khoản + nhập CSV, nhóm, hồ sơ, đề nghị GVHD, gửi/xét duyệt + snapshot, kiểm tra tương tự qua DB, seed dữ liệu mẫu | FR02–FR07, FR16, FR17 | **Đã xong** |
| 3 | Frontend: khung React, đăng nhập/refresh, layout theo vai trò, màn đăng ký đề tài + cảnh báo trùng, màn xét duyệt | FR01–FR08 (giao diện) | **Đã xong** |
| 4 | Thực hiện: mốc, tiến độ, upload tài liệu (Supabase Storage tới 50 MB / Cloudinary dự phòng), nhận xét, đóng đề tài, tải tài liệu có ký URL | FR09–FR12, FR24, FR27 | **Đã xong** |
| 5 | Thông báo + nhắc hạn (GitHub Actions), thống kê + dashboard Recharts + CSV, tra cứu kho đề tài | FR08, FR13, FR14 | **Đã xong** |
| 6 | Luồng ngoại lệ P2/P3: thay GV, hủy, rời nhóm, sửa kết quả, thay đổi sau duyệt, mở lại mốc; sao lưu | FR18–FR23, FR26 | **Đã xong** |
| 7 | E2E Playwright, Swagger, deploy Vercel + Render, bộ dữ liệu thực nghiệm FR06, tài liệu báo cáo | NFR01–NFR10 | **Đã xong** |
| 8 | Bổ sung theo đề cương (DC-00..24): Google SSO, email SMTP, hồ sơ cá nhân, GV công bố đề tài tuyển & SV ứng tuyển, hội đồng bảo vệ & chấm/chốt 2 bước, Kanban mốc, xuất Excel | FR28–FR39 | **Đã xong** |

## Tình trạng hoàn thành

- Toàn bộ Giai đoạn 1–7 và phần bổ sung theo đề cương (FR01–FR39, NFR01–NFR10) đã hoàn thiện và tách thành 2 repo độc lập: `BE_HTSVNCKH` (API Express 5 + Prisma) và `FE_HTSVNCKH` (React + Vite + shadcn/ui), dùng chung `shared/`.
- Chi tiết bằng chứng kiểm thử, hiệu năng, thực nghiệm FR06 và checklist triển khai xem tại `docs/BAO_CAO_HOAN_THANH.md`, `docs/agents/TRUY_VET.md` và `docs/VAN_HANH.md`.
