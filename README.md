# JCER Bus Tracker

Live college bus tracking with three roles: **students**, **drivers** and an **admin**. No dependencies, only Node 18+. Installable on phones (PWA).

## Run

```
ADMIN_KEY=yourSecretAdminKey node server.js
```

Open http://localhost:3000. The default admin key is `admin123`, so change it before sharing the link.

## The three roles

| Page | Who | What it does |
|---|---|---|
| `/student` | Students | Pick route and pickup stop. See the bus on a map, its speed, distance to your stop, estimated arrival, the full stop list and any notice from the admin. |
| `/driver` | Drivers | Log in with a personal key, tap Start trip. Phone shares GPS, keeps the screen awake, queues points offline. Can save stop locations by standing at the stop. |
| `/admin` | Transport office | Live map of every running bus, edit routes and stops, create driver accounts, publish a notice for students, see trip history. |

## First-time setup (about 10 minutes)

1. Start the server and open `/admin`, log in with the admin key.
2. **Routes and stops:** rename the 8 placeholder routes and enter the real stops and times from the college schedule. Click Save routes.
3. **Drivers:** add each driver, choose their route, give them the generated key, click Save drivers.
4. Drivers open `/driver`, log in once (the phone remembers the key) and, one time per stop, tap "Save my current location as this stop" while standing there. Or type latitude and longitude in the admin page.

## Admin features

- **Live buses:** map and table of all routes, running or not, driver name, last update, speed. "End trip" force-stops a trip.
- **Routes and stops:** add, rename, delete and reorder routes and stops, set times and coordinates.
- **Drivers:** one key per driver, tied to one route. Regenerate or remove a key at any time.
- **Notice:** one message shown at the top of the student page.
- **Trip history:** last 100 trips with driver, start, end, duration and number of GPS points.

If a bus stops sending for 5 minutes the server marks it not running and closes the trip. Wrong keys are limited to 20 tries per 10 minutes per IP.

## Optional shared driver key

`DRIVER_KEY=something` also lets one shared key work for any route. Leave it unset to use per-driver keys only.

## Deploying

Phones only give GPS to https pages, so host it with HTTPS. The server keeps live positions in memory and saves data to the `data/` folder, so it needs a host that runs a long-lived Node process with a persistent disk (Render, Railway, Fly.io or a VPS). Vercel serverless will not work for live tracking.

Back up the `data/` folder: `routes.json`, `drivers.json`, `notice.json`, `trips.json`.

## API

Public: `GET /api/routes`, `GET /api/notice`, `GET /api/live/:routeId`, `GET /api/stream/:routeId` (SSE)

Driver: `POST /api/driver/login`, `/api/trip`, `/api/location`, `/api/stop`

Admin (header `x-admin-key`): `POST /api/admin/login`, `GET /api/admin/live`, `POST /api/admin/endtrip`, `PUT /api/admin/routes`, `GET|PUT /api/admin/drivers`, `PUT /api/admin/notice`, `GET /api/admin/trips`
