"""Sample keys for an empty database, prefix demo:, shaped like a ride-hailing platform's hot data: drivers, their
positions (GEO), ratings, rides, a dispatch queue, ride events (stream), places (JSON), a request counter (time
series). Made-up values, fixed so every run writes the same keys; existing demo: keys of the same names are replaced.
"""
import json
import random

import redis

from app.info import modules

PREFIX = "demo:"
SURNAMES = ["Nguyễn", "Trần", "Lê", "Phạm", "Hoàng", "Vũ", "Đặng", "Bùi", "Đỗ", "Ngô"]
NAMES = ["Văn An", "Minh Châu", "Quốc Bảo", "Thu Hà", "Đức Huy", "Ngọc Lan", "Hải Nam", "Thanh Tùng", "Gia Linh",
         "Tuấn Kiệt", "Mai Anh", "Hoàng Long"]
CARS = ["VinFast VF 5", "VinFast VF e34", "VinFast VF 6", "VinFast VF 8", "VinFast VF 3"]
BIKES = ["VinFast Feliz", "VinFast Evo", "VinFast Vento"]
PLACES = [
    ("Hồ Hoàn Kiếm", 105.8522, 21.0287, "Hà Nội", "Danh thắng"),
    ("Ga Hà Nội", 105.8412, 21.0245, "Hà Nội", "Ga tàu"),
    ("Sân bay Nội Bài - Nhà ga T2", 105.8066, 21.2187, "Hà Nội", "Sân bay"),
    ("Bến xe Mỹ Đình", 105.7781, 21.0283, "Hà Nội", "Bến xe"),
    ("Bệnh viện Bạch Mai", 105.8411, 21.0010, "Hà Nội", "Bệnh viện"),
    ("Chợ Bến Thành", 106.6981, 10.7725, "TP.HCM", "Chợ"),
    ("Sân bay Tân Sơn Nhất - Ga quốc nội", 106.6633, 10.8141, "TP.HCM", "Sân bay"),
]
EVENTS = ["ride_requested", "driver_assigned", "driver_arrived", "ride_started", "ride_completed"]


def build(has_json: bool, has_ts: bool) -> list[tuple]:
    """Commands that write the sample, in order (list of argument tuples)."""
    rnd = random.Random(2026)
    cmds: list[tuple] = []
    drivers = []
    for i in range(12):
        did = f"d{1001 + i}"
        bike = i % 3 == 2
        name = f"{SURNAMES[i % len(SURNAMES)]} {NAMES[i]}"
        lon, lat = 105.80 + rnd.random() * 0.08, 20.99 + rnd.random() * 0.06
        rating = round(4.5 + rnd.random() * 0.5, 2)
        drivers.append((did, name, lon, lat, rating))
        cmds.append(("HSET", f"{PREFIX}driver:{did}", "name", name, "service", "Bike" if bike else "Taxi",
                     "vehicle", rnd.choice(BIKES if bike else CARS),
                     "plate", f"{rnd.choice(['29', '30'])}{'B' if bike else 'A'}-{rnd.randint(100, 999)}.{rnd.randint(10, 99)}",
                     "status", rnd.choice(["available", "available", "on_trip", "offline"]),
                     "rating", str(rating), "trips_today", str(rnd.randint(0, 18))))
    cmds.append(("GEOADD", f"{PREFIX}drivers:geo", *[x for d in drivers for x in (round(d[2], 6), round(d[3], 6), d[0])]))
    cmds.append(("ZADD", f"{PREFIX}drivers:rating", *[x for d in drivers for x in (d[4], d[0])]))
    cmds.append(("SADD", f"{PREFIX}drivers:online", *[d[0] for d in drivers[:9]]))
    for n in range(1, 6):
        rid = f"r{240000 + n}"
        a, b = rnd.sample(PLACES[:5], 2)
        fare = rnd.randint(4, 30) * 5000
        cmds.append(("HSET", f"{PREFIX}ride:{rid}", "customer", f"k{rnd.randint(10000, 99999)}",
                     "driver", drivers[n][0], "pickup", a[0], "dropoff", b[0], "fare_vnd", str(fare),
                     "status", EVENTS[min(n, 4)].removeprefix("ride_").removeprefix("driver_")))
        for event in EVENTS[:min(n, 4) + 1]:
            cmds.append(("XADD", f"{PREFIX}rides:events", "*", "ride", rid, "event", event, "driver", drivers[n][0]))
    cmds.append(("RPUSH", f"{PREFIX}queue:dispatch", *[json.dumps({"ride": f"r{240100 + i}", "service": s}, ensure_ascii=False)
                                                     for i, s in enumerate(["Taxi", "Bike", "Taxi", "Express"])]))
    cmds.append(("SET", f"{PREFIX}counter:rides_today", "1284"))
    cmds.append(("SET", f"{PREFIX}config:surge", json.dumps({"Hà Nội": 1.2, "TP.HCM": 1.0, "peak": ["07:00-09:00", "17:00-19:30"]},
                                                            ensure_ascii=False)))
    cmds.append(("SET", f"{PREFIX}session:7f3a9c", json.dumps({"user": "k20481", "app": "customer"}), "EX", 3600))
    cmds.append(("SET", f"{PREFIX}otp:0912345678", "482915", "EX", 300))
    if has_json:
        for i, (name, lon, lat, city, kind) in enumerate(PLACES):
            doc = {"name": name, "kind": kind, "city": city, "location": {"lon": lon, "lat": lat},
                   "pickup_points": [{"name": f"Cổng {j + 1}", "lon": round(lon + 0.0004 * j, 6), "lat": lat} for j in range(2)]}
            cmds.append(("JSON.SET", f"{PREFIX}poi:{i + 1}", "$", json.dumps(doc, ensure_ascii=False)))
    if has_ts:
        key = f"{PREFIX}ts:ride_requests"
        cmds.append(("TS.CREATE", key, "RETENTION", 86_400_000, "LABELS", "metric", "ride_requests", "city", "hanoi"))
        start = 1_796_317_200_000                              # fixed: 2026-12-04 00:00 +07
        for m in range(0, 24 * 60, 30):
            hour = m / 60
            base = 40 + 160 * max(0.0, 1 - abs(hour - 8) / 3) + 140 * max(0.0, 1 - abs(hour - 18) / 3)
            cmds.append(("TS.ADD", key, start + m * 60_000, int(base + rnd.randint(-10, 10))))
    return cmds


def write(r: redis.Redis) -> dict:
    try:
        names = {m["name"].lower() for m in modules(r)}
    except redis.ResponseError:
        names = set()
    has_json = bool(names & {"rejson", "redisjson", "json"})
    has_ts = bool(names & {"timeseries"})
    cmds = build(has_json, has_ts)
    keys = sorted({c[1] for c in cmds})
    pipe = r.pipeline(transaction=True)
    pipe.execute_command("DEL", *keys)
    for c in cmds:
        pipe.execute_command(*c)
    pipe.execute()
    return {"keys": len(keys), "json": has_json, "timeseries": has_ts}
