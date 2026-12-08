# AVT Zalo Auto (`avt-zalo-auto`)

Dịch vụ độc lập (standalone service) dùng để đồng bộ tin nhắn từ tài khoản Zalo cá nhân, xây dựng trên nền tảng Node.js, TypeScript, Express và thư viện [`zca-js`](https://www.npmjs.com/package/zca-js).

## Tính năng chính

- **Đăng nhập bằng mã QR & Lưu phiên tự động**: Hỗ trợ tạo phiên đăng nhập QR cho nhiều tài khoản Zalo cá nhân, lưu thông tin session (`<uid>.json`) và tự động khôi phục kết nối khi khởi động lại service.
- **Lắng nghe tin nhắn thời gian thực**: Nhận cả tin nhắn đến và tin nhắn gửi đi (`selfListen: true`), tự động trích xuất nội dung văn bản, hình ảnh, tệp đính kèm, sticker và cache thông tin hồ sơ người dùng (TTL 6 giờ).
- **Tự động đồng bộ tin nhắn bỏ lỡ**: Khi kết nối WebSocket thành công, service tự động yêu cầu các tin nhắn cũ trong 2 ngày gần nhất từ bộ đệm Zalo Web.
- **Đồng bộ lịch sử từ điện thoại theo yêu cầu**: Hỗ trợ khởi chạy job đồng bộ lịch sử hội thoại cá nhân từ điện thoại Zalo (từ 1 đến 14 ngày).
- **Gửi Webhook tới Django Backend**: Tự động đẩy sự kiện tin nhắn (đơn lẻ hoặc theo batch tối đa 50 tin nhắn/lần) và trạng thái tài khoản về Django, có cơ chế retry (tối đa 3 lần).
- **Giám sát lỗi với Sentry**: Tùy chọn tích hợp `@sentry/node` để ghi nhận lỗi Express, listener và webhook.

## Yêu cầu hệ thống

- **Node.js**: >= 20.x
- **npm**: >= 10.x
- **Docker** (tùy chọn, nếu triển khai bằng container)

## Cấu trúc dự án

```text
.
├── src/
│   ├── index.ts          # Khởi tạo Express server, định nghĩa HTTP endpoints và bootstrap
│   ├── zaloManager.ts    # Quản lý vòng đời tài khoản Zalo, QR login, listener và sync job
│   ├── webhookClient.ts  # HTTP client gửi webhook về Django (có retry & batching)
│   ├── sentry.ts         # Khởi tạo Sentry SDK
│   └── types.ts          # Định nghĩa TypeScript interfaces/types
├── sessions/             # Thư mục lưu file session Zalo (không commit lên git)
├── Dockerfile            # Multi-stage build với node:20-alpine
├── package.json
├── tsconfig.json
└── .env.example
```

## Cài đặt & Cấu hình

### 1. Cài đặt dependencies

```bash
npm install
```

### 2. Tạo file môi trường `.env`

Sao chép từ `.env.example` và cập nhật các giá trị phù hợp:

```bash
cp .env.example .env
```

| Biến môi trường | Bắt buộc | Mặc định | Mô tả |
| --- | --- | --- | --- |
| `PORT` | Không | `3001` | Cổng HTTP mà service lắng nghe. |
| `NODE_ENV` | Không | `development` | Môi trường chạy (`development` / `production`). |
| `DJANGO_WEBHOOK_URL` | Có | `http://app:8000/api/v1/hrm/zalo/internal` | Base URL của internal webhook bên Django backend. |
| `ZALO_SYNC_SECRET` | Có | `dev-zalo-sync-secret` | Khóa bí mật dùng chung cho header `X-Zalo-Sync-Secret` (cả inbound API và outbound webhook). |
| `SESSIONS_DIR` | Không | `/data/sessions` | Đường dẫn thư mục lưu file session Zalo (`./sessions` khi chạy local). |
| `USER_AGENT` | Không | Chrome 131 Win10 UA | User-Agent sử dụng khi đăng nhập và duy trì phiên Zalo Web. |
| `SENTRY_DSN` | Không | _(trống)_ | Sentry DSN để theo dõi lỗi. Để trống nếu không sử dụng. |
| `SENTRY_ENVIRONMENT` | Không | `NODE_ENV` hoặc `development` | Tên môi trường hiển thị trên Sentry. |

## Chạy ứng dụng

### Môi trường Development

```bash
npm run dev
```

Chạy với `tsx watch`, tự động reload khi mã nguồn thay đổi.

### Môi trường Production

```bash
npm run build
npm start
```

### Chạy bằng Docker

```bash
docker build -t avt-zalo-auto .
docker run -d \
  --name avt-zalo-auto \
  -p 3001:3001 \
  --env-file .env \
  -e SESSIONS_DIR=/data/sessions \
  -v zalo_sessions:/data/sessions \
  avt-zalo-auto
```

> **Lưu ý**: Nên mount volume vào `/data/sessions` để giữ lại phiên đăng nhập Zalo khi container khởi động lại hoặc rebuild.

## API Endpoints

Ngoại trừ `/health`, tất cả các endpoint khác đều yêu cầu header xác thực:

```http
X-Zalo-Sync-Secret: <ZALO_SYNC_SECRET>
```

| Method | Endpoint | Mô tả |
| --- | --- | --- |
| `GET` | `/health` | Kiểm tra trạng thái hoạt động của service và số lượng tài khoản đang quản lý. |
| `GET` | `/accounts` | Lấy danh sách các tài khoản Zalo đang hoạt động kèm trạng thái (`CONNECTED`, `DISCONNECTED`, `EXPIRED`). |
| `POST` | `/qr` | Khởi tạo phiên đăng nhập bằng mã QR, trả về `id`, `status` và ảnh QR dạng base64 (`qr_image`). |
| `GET` | `/qr/:id` | Kiểm tra trạng thái phiên đăng nhập QR (`GENERATING`, `READY`, `SCANNED`, `CONNECTED`, `EXPIRED`, `DECLINED`, `ERROR`). |
| `POST` | `/accounts/:uid/disconnect` | Ngắt kết nối listener, xóa file session của tài khoản `uid` và gửi trạng thái `DISCONNECTED` về Django. |
| `POST` | `/accounts/:uid/sync` | Bắt đầu job đồng bộ lịch sử tin nhắn từ điện thoại. Body JSON tùy chọn: `{ "days": 2 }` (giới hạn từ `1` đến `14` ngày). |
| `GET` | `/sync/:jobId` | Kiểm tra tiến độ job đồng bộ (`WAITING_CONFIRM`, `SYNCING`, `COMPLETED`, `FAILED`). |

## Outbound Webhooks (Gửi tới Django)

Service gửi request `POST` kèm header `X-Zalo-Sync-Secret` tới `DJANGO_WEBHOOK_URL`:

- `POST {DJANGO_WEBHOOK_URL}/webhook/message`: Gửi từng tin nhắn mới theo thời gian thực.
- `POST {DJANGO_WEBHOOK_URL}/webhook/messages/batch`: Gửi danh sách tin nhắn (theo từng gói 50 tin nhắn) khi đồng bộ tin nhắn cũ hoặc đồng bộ lịch sử từ điện thoại.
- `POST {DJANGO_WEBHOOK_URL}/webhook/status`: Cập nhật trạng thái kết nối tài khoản (`CONNECTED`, `DISCONNECTED`, `EXPIRED`).

## Lưu ý bảo mật

- Các file trong thư mục `sessions/` chứa `cookie` và `imei` của tài khoản Zalo cá nhân. Tuyệt đối **không** commit thư mục `sessions/` hoặc file `.env` lên kho mã nguồn.
- Sử dụng chuỗi `ZALO_SYNC_SECRET` đủ mạnh ở môi trường production và chỉ mở port `3001` trong mạng nội bộ giữa service này và Django backend.
