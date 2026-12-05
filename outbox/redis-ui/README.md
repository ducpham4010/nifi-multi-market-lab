# apps/redis-ui

Trang web làm việc với Redis: duyệt và sửa key, chạy lệnh như `redis-cli`, theo dõi server, và hướng dẫn các lệnh cơ
bản cho người mới (bấm là chạy). **Kết nối Redis cấu hình
ngay trên trang** (máy chủ, cổng, tài khoản ACL, TLS, chế độ chỉ đọc), không hardcode, không qua biến môi trường. Thêm
bao nhiêu Redis cũng được, chuyển qua lại bằng ô chọn trên thanh trên cùng.

Staging: http://redis-ui.staging.192.168.102.4.sslip.io:31080

```
Trình duyệt ──▶ redis-ui (FastAPI, redis-py) ──▶ Redis 1, Redis 2, ... (cấu hình trên trang)
 trang tĩnh      /api/..., cookie phiên              vd. redis.staging.svc:6379
                 /data/redis-ui.json (PVC): tài khoản redis-ui + các kết nối Redis
```

Trình duyệt không nói chuyện thẳng với Redis: mọi lệnh đi qua server của app, mật khẩu Redis chỉ nằm ở server.

## Lần đầu mở trang

1. Trang đăng nhập hiện form **tạo tài khoản quản trị** (chỉ khi app chưa có tài khoản nào). Đây là tài khoản của
   redis-ui, không phải tài khoản Redis; thêm người khác ở trang Tài khoản.
2. Trang Kết nối mở form **Thêm kết nối Redis**. Với Redis staging của lab:
   - Máy chủ `redis.staging.svc`, cổng `6379`, để trống tên đăng nhập (user `default`).
   - Mật khẩu: `REDIS_PASSWORD` trong `.env` của lab-platform (mặc định `redis@123`).
   - Hoặc dán URL `redis://:mật-khẩu@redis.staging.svc:6379/0` vào ô đầu form, form tự điền.
3. Bấm **Kiểm tra kết nối** (PING, phiên bản, số key, độ trễ), rồi **Thêm kết nối**.

Database trống thì trang Key có nút **Tạo dữ liệu mẫu**: khoảng 35 key tiền tố `demo:` theo nghiệp vụ gọi xe (tài
xế, vị trí GEO, điểm đánh giá, chuyến xe, stream sự kiện chuyến, hàng đợi điều phối, địa điểm JSON, số yêu cầu theo giờ
dạng time series). Dữ liệu tự bịa, ghi lại lần nữa thì thay đúng các key đó.

Ai mở trang trước khi có tài khoản thì người đó tạo tài khoản đầu tiên: deploy xong thì vào tạo ngay.

## Trên trang

| Địa chỉ | Trang |
|---|---|
| `#/ket-noi` | **Kết nối**: mỗi Redis một thẻ, tự kiểm tra (phiên bản, vai trò, số key, bộ nhớ, độ trễ) hoặc báo lỗi dễ hiểu (sai mật khẩu, từ chối kết nối, không phân giải được tên máy, lỗi TLS). Thêm, sửa, xoá; màu riêng cho từng kết nối |
| `#/c/<id>/keys?db=0&k=<key>` | **Key**: danh sách key bên trái, nội dung key bên phải (mục dưới) |
| `#/c/<id>/cli?db=0` | **CLI** (mục dưới) |
| `#/c/<id>/huong-dan?bai=hash`, `#/huong-dan` | **Hướng dẫn** cho người mới (mục dưới) |
| `#/c/<id>/tong-quan` | **Tổng quan**: phiên bản, thời gian chạy, bộ nhớ (so với `maxmemory`), client, lệnh/giây, tỉ lệ đọc trúng, số key; biểu đồ lệnh/giây và bộ nhớ cập nhật 3 giây một lần (5 phút gần nhất); lệnh dùng nhiều nhất; database có dữ liệu; module; AOF/RDB; slow log; client đang kết nối; toàn bộ `INFO` có ô tìm |
| `#/tai-khoan` | **Tài khoản**: đổi mật khẩu, thêm/xoá tài khoản redis-ui, đăng xuất |

Ô chọn database (`db0` … `db15`, kèm số key) ở thanh trên áp dụng cho cả trang Key và CLI. Sáng/tối theo máy, đổi
được bằng nút ở cột trái. Trên điện thoại, cột trái thành thanh dưới đáy và trang Key hiện danh sách hoặc nội dung.

### Key

- **Danh sách** dùng `SCAN` (không dùng `KEYS`). Mỗi lượt quét tới khi đủ 300 key hoặc hết 0,5 giây; "Quét tiếp"
  để đi tiếp.
  - Lọc theo mẫu (`demo:driver:*`; gõ chữ thường thì thành `*chữ*`) và theo kiểu.
  - Lọc trên database lớn thì danh sách mới chỉ là một phần. Mỗi lệnh `SCAN … COUNT 1000` xem khoảng 1.000 key dù
    `MATCH` là gì, nên dòng trên danh sách ghi đã quét bao nhiêu (`đã quét 32% (660.000/2.003.000 key)`). Chưa thấy
    key nào khớp không có nghĩa là không có.
  - "Quét hết" quét tiếp cho tới cuối database. Nút dừng khi đã có 5.000 key khớp; lúc đó nên thu hẹp bộ lọc.
  - Chữ gõ vào ô lọc còn được tra thẳng như một tên key (`TYPE`, O(1)). Có key mang đúng tên đó thì nó hiện đầu danh
    sách, mục "Đúng tên", dù `SCAN` chưa tới.
  - Tạo key trùng tên thì hộp thoại báo kiểu và TTL của key đang có, kèm nút "Mở key này".
  - Đo trên Redis 8.12 có 2 triệu key (máy host gọi máy lab):
    - Một lệnh `SCAN COUNT 1000` chiếm khoảng 0,33 ms của server.
    - Một lượt 0,5 giây xem được khoảng 600.000–700.000 key.
    - Quét hết 2 triệu key mất khoảng 1,5 giây.
  - Hai cách hiện: danh sách, hoặc cây thư mục theo dấu `:`.
  - Mỗi key có nhãn kiểu và TTL còn lại. Phím `/` để lọc, `↑` `↓` để chuyển key.
- **Một key**: kiểu, TTL (đếm ngược; bấm để đặt hoặc bỏ), số phần tử, `MEMORY USAGE`, `OBJECT ENCODING`; đổi tên
  (`RENAMENX`, hoặc `RENAME` nếu chọn ghi đè), xoá (`UNLINK`).

| Kiểu | Xem | Sửa |
|---|---|---|
| string | Văn bản, JSON (tô màu), hex. Giá trị dài hơn 512 KB chỉ hiện phần đầu, nhưng nút chép (tới 16 MB) và tải về vẫn lấy đủ cả giá trị | Sửa cả giá trị, giữ TTL (`SET … KEEPTTL`) |
| hash | Bảng trường/giá trị, lọc (`HSCAN MATCH`), 100 dòng một trang | Thêm, sửa (cả tên trường), xoá trường |
| list | Bảng theo chỉ số | Thêm vào đầu/cuối, sửa, xoá phần tử theo vị trí |
| set | Bảng phần tử, lọc | Thêm nhiều phần tử, sửa, xoá |
| sorted set | Bảng hạng/phần tử/điểm, tăng hoặc giảm dần, lọc. Sorted set do `GEOADD` tạo có thêm cột toạ độ (`GEOPOS`), bấm để mở OpenStreetMap | Thêm, đổi điểm, đổi tên, xoá |
| stream | Bản ghi mới nhất trước, giờ tạo lấy từ ID, số nhóm consumer | Thêm bản ghi (`XADD`), xoá (`XDEL`) |
| JSON (RedisJSON) | Tài liệu tô màu | Sửa cả tài liệu (`JSON.SET key $`) |
| time series | Biểu đồ và bảng mẫu gần nhất, `TS.INFO`, nhãn | Thêm mẫu (`TS.ADD`) |
| vector set, bloom, cuckoo, top-k, count-min, t-digest | `VINFO` / `BF.INFO` …; vector set kèm vài phần tử ngẫu nhiên | Dùng CLI |

Sửa một phần tử thì app kiểm tra phần tử đó chưa bị ai đổi (`WATCH` + `MULTI`): danh sách vừa thay đổi ở nơi khác thì
báo "tải lại" chứ không sửa nhầm chỗ. Key, trường, giá trị không phải UTF-8 hiện nhãn `BIN` với `\xNN`; xem và xoá
được, sửa thì dùng CLI.

### CLI

- Gõ như `redis-cli`: tham số có khoảng trắng đặt trong `"…"` (hiểu `\n`, `\t`, `\xHH`) hoặc `'…'`. Kết quả hiện như
  redis-cli (`"chuỗi"`, `(integer) 1`, `(nil)`, `(error) …`, mảng đánh số lồng nhau).
- `Enter` chạy, `Shift+Enter` xuống dòng: nhiều dòng chạy lần lượt trên **cùng một kết nối**, nên `MULTI` … `EXEC`
  dùng được (MULTI chưa EXEC thì app tự `DISCARD`).
- Gợi ý lệnh khi gõ (`Tab`), dòng cú pháp và mô tả của lệnh đang gõ lấy từ `COMMAND DOCS` của chính server (có cả
  lệnh module như `FT.SEARCH`, `JSON.SET`). `↑` `↓` lịch sử (lưu trong trình duyệt, theo kết nối), `Ctrl+L` hoặc
  `clear` xoá màn hình, `help` xem hướng dẫn.
- `SELECT n` đổi database cho cả trang.
- Không chạy được ở đây: `SUBSCRIBE`/`MONITOR` (cần giữ kết nối), `AUTH`, `HELLO`, `QUIT`, `RESET`, `CLIENT REPLY`.
  Lệnh chặn (`BLPOP`…) chờ tối đa 15 giây.
- Hỏi lại trước khi chạy: `FLUSHDB`, `FLUSHALL`, `KEYS`, `SHUTDOWN`, `DEBUG`, `CONFIG SET/REWRITE`, `SWAPDB`,
  `ACL SETUSER/DELUSER`, `MODULE LOAD/UNLOAD`, `SCRIPT FLUSH`, `FUNCTION FLUSH/DELETE`, `CLIENT KILL/PAUSE`, `REPLICAOF`…
- Mỗi lần chạy ghi một dòng vào log của app: kết nối, người chạy, tên lệnh (không ghi tham số).

### Hướng dẫn

14 bài cho người mới dùng Redis, ví dụ theo nghiệp vụ gọi xe: làm quen (key, database, SCAN), string (OTP, bộ đếm, khoá
NX), TTL, hash (hồ sơ tài xế), list (hàng đợi điều phối, LMOVE, BLPOP), set (tài xế online ở sân bay), sorted set (xếp
hạng), GEO (tài xế gần điểm đón), stream (sự kiện chuyến, nhóm consumer), JSON, tìm kiếm bằng Query Engine (cả
geofence `GEOSHAPE`), giao dịch/Lua/pub-sub, theo dõi và lệnh nên tránh, bảng tra nhanh.

- Mỗi lệnh có giải thích và kết quả in sẵn. Bấm **Chạy** là lệnh chạy trong CLI đặt ngay cạnh bài (trên kết nối và
  database đang chọn); ✎ đưa lệnh vào ô gõ để sửa. Cuối mỗi bài có lệnh Dọn dẹp.
- Ví dụ chỉ dùng key tiền tố `hoc:`. Database đang có key thì bài gợi ý chuyển sang một database trống.
- Bài Tìm kiếm chạy trên db0 (Query Engine báo `Cannot create index on db != 0` ở database khác): bài có nút chuyển.
- Đọc được cả khi chưa có kết nối nào (`#/huong-dan`); bài đã xem được đánh dấu (lưu trong trình duyệt).
- Nội dung nằm trong [app/static/guide.json](app/static/guide.json). Kết quả in trong bài lấy từ Redis 8.12 thật:
  `tests/test_redis.py::test_guide_examples` chạy lần lượt mọi bài trên database trống, so từng kết quả (trừ kết quả
  đổi theo lần chạy như ID stream, TTL, `INFO`, được đánh dấu `vary`) và kiểm tra phần Dọn dẹp không sót key. Sửa bài
  thì chạy test đó với `REDIS_UI_GUIDE_UPDATE=1` để ghi lại kết quả mới vào file, rồi đọc lại diff.

### Kết nối chỉ đọc

Bật "Chỉ đọc" trong cấu hình kết nối thì app chặn mọi thay đổi:
- Trang Key ẩn nút sửa; API sửa trả 403.
- CLI hỏi `COMMAND INFO` của server: lệnh có cờ `write`/`may_replicate` bị chặn, cùng các lệnh quản trị và chạy script
  (`CONFIG SET`, `EVAL`, `FCALL`, `PUBLISH`, `SAVE`…).

Dùng khi xem Redis thật mà không muốn lỡ tay. An toàn hơn nữa thì tạo user ACL chỉ đọc trên Redis rồi dùng user đó.

## API

Mọi đường dẫn cần đăng nhập (cookie phiên, hoặc `curl -u user:mật-khẩu`), trừ `/healthz`, `/login`, `/api/login`,
`/api/logout`, `/api/setup`. Key, trường, giá trị gửi dưới dạng chuỗi UTF-8, hoặc `{"b64": "..."}` khi là dữ liệu nhị
phân (trong URL: `k=` hoặc `kb=`).

| Đường dẫn | Việc |
|---|---|
| `GET/POST /api/setup` | App cần tạo tài khoản đầu tiên chưa; tạo nó (chỉ khi chưa có tài khoản nào) |
| `POST /api/login`, `/api/logout`, `GET /api/me` | Đăng nhập (sai 5 lần trong 5 phút thì khoá tên đó 5 phút), đăng xuất, ai đang đăng nhập |
| `POST /api/account/password`, `GET/POST /api/users`, `DELETE /api/users/{tên}` | Đổi mật khẩu, tài khoản redis-ui |
| `GET/POST /api/connections`, `GET/PUT/DELETE /api/connections/{id}` | Kết nối Redis. Không bao giờ trả mật khẩu (chỉ `has_password`). PUT không kèm `password` thì giữ mật khẩu cũ, `"password": ""` thì bỏ |
| `POST /api/connections/test`, `GET /api/connections/{id}/probe` | Kiểm tra kết nối (form chưa lưu / kết nối đã lưu) |
| `GET /api/c/{id}/dbs` | Số database và số key mỗi database |
| `GET /api/c/{id}/keys?db=&cursor=&match=&type=&count=&exact=` | Một lượt `SCAN` (tối đa 0,5 giây), kèm kiểu, TTL, `scanned` (số key đã xem). `exact`: tra thẳng tên đó |
| `GET /api/c/{id}/key?db=&k=`, `GET /api/c/{id}/key/items?db=&k=&kind=&cursor=&match=&rev=` | Một key và trang đầu nội dung; các trang sau |
| `GET /api/c/{id}/key/raw?db=&k=` | Toàn bộ giá trị của key string, dạng byte (`application/octet-stream`), gửi từng khúc 1 MB bằng `GETRANGE` để app không giữ cả giá trị lớn trong RAM |
| `PUT /api/c/{id}/key/value`, `POST /api/c/{id}/key/{edit,create,rename,ttl,delete}` | Sửa (403 khi kết nối chỉ đọc; 409 khi key vừa đổi ở nơi khác) |
| `POST /api/c/{id}/cli` | `{"db", "lines": [...], "confirm"}` → kết quả từng dòng; 409 kèm `confirm` nếu có lệnh cần xác nhận |
| `GET /api/c/{id}/commands` | Lệnh, mô tả, cú pháp (`COMMAND DOCS`, cache 10 phút) |
| `GET /api/c/{id}/overview`, `/metrics` | Tổng quan; số liệu cho biểu đồ |
| `POST /api/c/{id}/sample` | Ghi dữ liệu mẫu `demo:` |

Redis không với tới được thì API trả 502 kèm lý do; Redis báo lỗi lệnh thì 400.

## Lưu trữ và bảo mật

- Tài khoản (mật khẩu băm scrypt), các kết nối Redis (mật khẩu Redis để nguyên, vì app phải gửi nó cho Redis) và khoá
  ký cookie nằm trong một file `DATA_DIR/redis-ui.json`, quyền `0600`, ghi lại nguyên file mỗi lần đổi (file tạm rồi
  đổi tên, không bao giờ dở dang).
- Trên staging, `DATA_DIR=/data` là PVC `redis-ui-data` (local-path). Mất PVC thì mất tài khoản và kết nối: mở trang sẽ
  lại hiện form tạo tài khoản đầu tiên.
- Không có Secret nào cho app này: `up.sh` của lab-platform không phải làm gì.
- Cookie phiên ký HMAC, kèm mã băm mật khẩu hiện tại: đổi mật khẩu hoặc xoá tài khoản là các phiên cũ hết hiệu lực.
- POST/PUT/DELETE mang header `Origin` của trang khác bị chặn (403).
- App với tới được máy nào thì kết nối được máy đó (kể cả Redis ngoài cụm): chỉ đưa tài khoản redis-ui cho người được
  phép.
- Chỉ hỗ trợ Redis đơn (standalone). Redis Cluster, Sentinel chưa hỗ trợ.

## Chạy trên máy dev

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
.venv/bin/pytest -q                                      # test không cần Redis; test Redis bị bỏ qua
.venv/bin/uvicorn --factory app.main:make_app --reload --port 8080   # http://localhost:8080, dữ liệu trong ./data
```

Redis staging của lab nhận kết nối từ LAN ở `192.168.102.4:31379`: thêm kết nối đó trên trang là dùng được.

Test với Redis thật cần một database **trống** (test ghi vào rồi `FLUSHDB`), vd. database 15 của Redis staging. Bài
Tìm kiếm của hướng dẫn chạy trên db0 của cùng server (không `FLUSHDB`, chỉ chạy khi db0 trống, tự xoá chỉ mục và key):

```bash
REDIS_UI_TEST_URL='redis://:MẬT-KHẨU@192.168.102.4:31379/15' .venv/bin/pytest -q tests/test_redis.py
# sửa guide.json xong: ghi lại kết quả thật vào file
REDIS_UI_GUIDE_UPDATE=1 REDIS_UI_TEST_URL='...' .venv/bin/pytest -q tests/test_redis.py -k guide
```

Docker: `docker build -t redis-ui . && docker run --rm -p 8080:8080 -v redis-ui-data:/data redis-ui`.

## Release

GitFlow như `apps/first-web` (component `pipeline-build-k8s` của `ci/templates`). Push `release/vX.Y.Z` thì image
được build và deploy lên staging (`workloads/apps/staging/redis-ui` trong `infra/apps-nonprod`).
