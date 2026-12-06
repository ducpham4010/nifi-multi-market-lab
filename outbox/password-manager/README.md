# password-manager

Trình quản lý mật khẩu tự cài đặt, chạy bằng Docker hoặc Kubernetes. Mọi mục được **mã hoá ngay trên trình duyệt**
trước khi gửi đi. Máy chủ chỉ giữ bản mã: không có mật khẩu chính thì không ai đọc được, kể cả quản trị viên hay
người lấy được file dữ liệu.

- FastAPI + một trang HTML/CSS/JS module (`app/static/`, không bước build, không tải gì từ trang khác).
- SQLite trong `DATA_DIR` (một file). Một pod, một volume.
- HTTPS mặc định, chứng chỉ tự ký tự tạo lần đầu chạy. Trình duyệt chỉ cho dùng Web Crypto trên HTTPS hoặc
  localhost, và việc giải mã kho cần Web Crypto.

## Tính năng

- **Đăng nhập** bằng tên đăng nhập và mật khẩu chính.
  - Lần đầu mở trang thì tạo kho (tài khoản quản trị).
  - Quản trị viên mời thêm người bằng link dùng một lần (72 giờ). Người được mời tự đặt mật khẩu chính.
  - Mỗi người một kho riêng. Quản trị viên không đọc được kho của người khác.
- **Mục đăng nhập:**
  - tên đăng nhập, mật khẩu, nhiều website, mã 2 bước (TOTP), trường thêm (có thể che như mật khẩu), ghi chú;
  - 10 mật khẩu cũ gần nhất.
- **Ghi chú bảo mật:** khoá API, wifi, mã khôi phục…
- **Sắp xếp và tìm:**
  - thư mục, yêu thích;
  - tìm không phân biệt dấu và hoa thường ("may chu da nang" ra "Máy chủ Đà Nẵng");
  - phím tắt `⌘K`/`Ctrl K` (tìm), `↑` `↓` (chọn mục), `⌘S`/`Ctrl S` (lưu), `Esc` (huỷ sửa).
- **Kiểm tra mật khẩu:** mật khẩu yếu, mật khẩu dùng cho nhiều mục, mật khẩu hơn 1 năm chưa đổi.
- **Tạo mật khẩu ngẫu nhiên** (`crypto.getRandomValues`): chọn độ dài và loại ký tự, tránh ký tự dễ nhầm.
- **Chép vào clipboard:** mật khẩu, mã 2 bước và trường bí mật tự xoá khỏi clipboard sau 30 giây (chỉnh được).
- **Tự khoá:**
  - sau 15 phút không dùng (chỉnh được 1 phút – 4 giờ);
  - khi bấm khoá, tải lại trang hoặc đóng tab;
  - khi phiên trên máy chủ hết hạn.
- **Nhập và xuất:**
  - nhập CSV từ Chrome/Edge, Firefox, Bitwarden; bỏ qua mục trùng;
  - xuất bản sao lưu mã hoá (`.json`) và CSV không mã hoá (định dạng Bitwarden).
- **Nhật ký hoạt động:** mở khoá, nhập sai, bị chặn, đổi mật khẩu chính.
- Giao diện sáng/tối, dùng được trên điện thoại.

## Cách mã hoá

```
mật khẩu chính ──PBKDF2-SHA256, 600.000 vòng, salt riêng từng tài khoản──▶ khoá chính (256 bit)
khoá chính ──HKDF "password-manager/auth"──▶ khoá xác thực: gửi lên khi đăng nhập, máy chủ giữ SHA-256 có salt
khoá chính ──HKDF "password-manager/wrap"──▶ khoá bọc (AES-256-GCM): mở khoá của kho, không rời trình duyệt
khoá của kho (AES-256 ngẫu nhiên, tạo trên trình duyệt) ──AES-256-GCM──▶ từng mục
```

- **Mật khẩu chính không rời trình duyệt.** Máy chủ nhận khoá xác thực, một giá trị dẫn xuất riêng, không giải mã
  được gì.
- **Bản mã gắn với id của mục** (AES-GCM additional data): máy chủ không tráo được bản mã giữa các mục.
- **Đổi mật khẩu chính** chỉ bọc lại khoá của kho, các mục giữ nguyên. Mọi phiên khác bị đăng xuất.
- **Mật khẩu tiếng Việt** được chuẩn hoá NFC trước khi băm: gõ có dấu theo kiểu nào cũng ra cùng một khoá.
- **Máy chủ lưu:**
  - tên đăng nhập;
  - KDF salt và số vòng;
  - mã băm khoá xác thực;
  - khoá của kho đã bọc;
  - bản mã từng mục (cùng số lượng và thời điểm sửa);
  - nhật ký hoạt động.
- **Máy chủ không lưu:** mật khẩu chính, khoá giải mã, nội dung mục.
- **Chống đoán mật khẩu:**
  - sai 10 lần trong 15 phút thì tên đăng nhập đó bị chặn tới hết 15 phút;
  - mỗi lần đoán tốn 600.000 vòng PBKDF2 trên máy người đoán.
- **Cứng hoá trang web:**
  - Content-Security-Policy không cho script/style inline hay tài nguyên từ trang khác;
  - cookie phiên `HttpOnly`, `Secure`, `SameSite=Strict`;
  - chặn POST/PUT/DELETE có `Origin` lạ;
  - không cache trang hay API;
  - không tải favicon của các website đã lưu (sẽ lộ danh sách website).

**Giới hạn cần biết:**
- **Quên mật khẩu chính là mất kho.** Không có chức năng đặt lại. Quản trị viên chỉ xoá tài khoản rồi mời lại.
- **Mã JS do chính máy chủ phục vụ.** Ai sửa được máy chủ (hoặc image) thì có thể sửa trang để lấy mật khẩu chính
  ở lần mở khoá sau. Web vault của các trình quản lý mật khẩu khác cũng vậy. Chỉ cài từ mã nguồn tin được, giữ quyền
  truy cập máy chủ chặt.
- **Không có tiện ích trình duyệt**, không tự điền: chép rồi dán.
- **Lưu mã 2 bước cùng mật khẩu** thì ai mở được kho cũng có cả hai yếu tố. Tiện, nhưng là đánh đổi.

## Chạy bằng Docker

```bash
docker compose up -d --build        # https://localhost:8443
```

- `compose.yaml` chỉ mở cổng cho chính máy đó (`127.0.0.1:8443`), filesystem chỉ đọc, bỏ mọi capability.
- Dữ liệu nằm trong volume `data`.
- Mở cho máy khác trong LAN:
  1. Đổi `ports` thành `"8443:8443"`.
  2. Thêm tên hoặc IP mà mọi người gõ vào `TLS_HOSTNAMES`, ví dụ `localhost,vault.congty.local,10.0.0.5`.
  3. `docker compose up -d` lại: chứng chỉ được tạo lại cho các tên mới.

Không dùng compose:

```bash
docker build -t password-manager .
docker run -d --name password-manager -p 127.0.0.1:8443:8443 -v password-manager-data:/data password-manager
```

## Chạy trên Kubernetes

Thư mục `k8s/` là bộ manifest dùng được cho cụm bất kỳ: Deployment (1 pod, `Recreate`), Service cổng 443, PVC.

```bash
# sửa newName/newTag trong k8s/kustomization.yaml thành image đã build
kubectl create namespace password-manager
kubectl apply -k k8s -n password-manager
kubectl -n password-manager port-forward svc/password-manager 8443:443     # https://localhost:8443
```

- **Mở bằng tên miền:** đưa TLS tới Service cổng 443 mà không giải mã (TLS passthrough, ví dụ TLSRoute của Gateway
  API), rồi thêm tên đó vào `TLS_HOSTNAMES` trong `deployment.yaml`.
- **Proxy tự giải mã TLS** (Ingress có chứng chỉ thật): đặt `TLS=off` để pod chạy HTTP trên 8080, và sửa cổng,
  probe theo đó.

## Trên lab (GitOps)

Workload `workloads/apps/staging/password-manager` trong `infra/apps-nonprod`:
<https://password-manager.staging.192.168.102.4.sslip.io:31443>

- **Đường vào:** TLSRoute gắn vào listener TLS passthrough (`nifi-tls`, NodePort 31443) của Gateway lab. Envoy chọn
  backend theo SNI và không giải mã, nên dữ liệu được mã hoá suốt từ trình duyệt tới pod.
- **Tài khoản:** người mở trang đầu tiên tạo tài khoản quản trị. Deploy xong thì vào tạo ngay.
- **Dữ liệu:** nằm trên PVC `password-manager-data`. Không Secret, `up.sh` của lab-platform không làm gì.
- **Deploy:** push nhánh `release/vX.Y.Z` (luồng GitFlow như first-web).

## Chứng chỉ HTTPS

Lần đầu chạy, app tạo chứng chỉ tự ký (EC P-256, 825 ngày) trong `DATA_DIR/tls` cho các tên trong
`TLS_HOSTNAMES` cùng `localhost`/`127.0.0.1`. Chứng chỉ được tạo lại khi còn dưới 30 ngày hoặc thiếu tên. Trình
duyệt cảnh báo một lần: chọn "Nâng cao → Tiếp tục".

Muốn hết cảnh báo hẳn, tải chứng chỉ ở **Cài đặt → Giới thiệu** (hoặc `https://<máy chủ>/tls/cert.pem`) rồi đặt là
tin cậy trên máy:

- **macOS:** mở file → Keychain Access → chứng chỉ mang tên máy chủ (vd. `localhost`) → Trust → *Always Trust*.
- **Windows:** mở file → Install Certificate → Current User → *Trusted Root Certification Authorities*.
- **Linux (Chrome):** `chrome://certificate-manager` → Local certificates → Custom → Import.

Có chứng chỉ thật thì đặt `TLS_CERT_FILE` và `TLS_KEY_FILE` (file PEM).

## Biến môi trường

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `DATA_DIR` | `/data` (image), `data` (chạy tay) | Database `password-manager.db` và chứng chỉ tự ký `tls/` |
| `TLS` | `auto` | `off`: HTTP thường, chỉ dùng sau proxy TLS hoặc mở bằng `http://localhost` |
| `TLS_HOSTNAMES` | (trống) | Tên/IP ghi vào chứng chỉ tự ký, phân cách bằng dấu phẩy. Luôn có `localhost`, `127.0.0.1` |
| `TLS_CERT_FILE`, `TLS_KEY_FILE` | (trống) | Chứng chỉ riêng thay cho chứng chỉ tự ký |
| `PORT` | `8443` (TLS), `8080` (`TLS=off`) | Cổng nghe |
| `HOST` | `0.0.0.0` | Địa chỉ nghe |

## Sao lưu và khôi phục

- **Trên trang:** Cài đặt → Nhập / Xuất → **Tải bản sao lưu mã hoá**.
  - File `.json` chứa bản mã và khoá đã bọc. Cất ở đâu cũng an toàn.
  - Nhập lại ở cài đặt nào cũng được (kể cả vào tài khoản khác), bằng mật khẩu chính lúc xuất.
- **Cả máy chủ:** sao lưu thư mục `DATA_DIR` (hoặc `sqlite3 password-manager.db ".backup bak.db"` khi app đang chạy).

## API

Trang web dùng các đường dẫn dưới đây (JSON). Bản mã có dạng `1.<base64(iv ‖ AES-GCM)>`.

| Đường dẫn | Việc |
|---|---|
| `GET /healthz` | Kiểm tra sống (không cần đăng nhập) |
| `GET /api/status` | Đã có tài khoản chưa, số vòng KDF mặc định, phiên bản |
| `POST /api/setup` | Tạo tài khoản đầu tiên (chỉ khi chưa có ai) |
| `POST /api/prelogin` | KDF salt và số vòng của một tên đăng nhập. Tên không tồn tại vẫn nhận salt giả, cố định theo tên |
| `POST /api/login`, `POST /api/logout` | Mở phiên bằng khoá xác thực; kết thúc phiên |
| `GET /api/items`, `POST /api/items`, `POST /api/items/bulk` | Đọc, thêm, thêm nhiều mục (bản mã). Id là UUID do trình duyệt tạo |
| `PUT /api/items/{id}`, `DELETE /api/items/{id}?rev=` | Sửa, xoá. `rev` lệch thì 409 (mục vừa sửa ở nơi khác) |
| `PUT /api/account/prefs`, `POST /api/account/password`, `GET /api/account/events` | Tự khoá/clipboard; đổi mật khẩu chính; nhật ký |
| `GET /api/users`, `DELETE /api/users/{id}`, `POST/DELETE /api/invites` | Quản trị: người dùng, lời mời |
| `POST /api/invites/check`, `POST /api/invites/accept` | Mở link mời, tạo tài khoản từ lời mời |

## Phát triển

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
.venv/bin/pytest -q                       # API + (có node) module JS và đối chiếu mã hoá Python ↔ trình duyệt
DATA_DIR=data TLS_HOSTNAMES=localhost .venv/bin/python -m app    # https://localhost:8443
```

- **`tests/vaultclient.py`** làm lại phần mã hoá của `crypto.js` bằng Python.
- **`tests/test_js.py`** chạy `tests/js/selftest.mjs` bằng Node: TOTP theo vector RFC 6238, tạo mật khẩu, ước lượng
  độ mạnh, CSV. Python và trình duyệt phải ra cùng khoá xác thực và đọc được bản mã của nhau.
- **Sửa bảng:** thêm migration mới vào `MIGRATIONS` trong `app/store.py`, không sửa migration đã chạy.
