# JCER Bus Tracker

Live tracking for the 8 college bus routes (Jain College of Engineering & Research, Udyambag, Belagavi). The driver's phone sends its GPS position to a server, and students watch their bus on a map next to the route's pickup timings. No packages to install: it only needs Node.js 16 or newer.

## Run it

```bash
node server.js
```

- Driver page: `http://localhost:3000/driver`
- Student page: `http://localhost:3000/student`

Default driver key is `jcer123`. Change it before real use:

```bash
DRIVER_KEY=your-secret PORT=8080 node server.js
```

## The routes

All 8 routes, bus numbers, pickup points and times are in `data/routes.json`, copied from the college transport sheet. Edit that file if a time or stop changes, then restart the server.

| Route | Name | Bus number | Stops |
| --- | --- | --- | --- |
| 1 | Shahapur & Vadagaon | KA 22 AA 5188 | 12 |
| 2 | Mahantesh Nagar | KA 22 D 9933 | 12 |
| 3 | APMC Sadashiv Nagar | KA 22 C 3146 | 9 |
| 4 | Ganeshpur Route | KA 22 AA 5186 | 9 |
| 5 | R.T.O. Circle | KA 22 C 6519 | 12 |
| 6 | Sambra | KA 22 AA 5187 | 15 |
| 7 | Railway Station Circle | KA 22 AA 4948 | 7 |
| 8 | Peeranwadi Route (pickup only, no drop) | KA 22 C 0904 | 7 |

## One-time setup: save the stop locations

The sheet has stop names and times but not GPS coordinates, so the app learns them from the drivers:

1. On the driver page, open "Set up stop locations", choose the route.
2. Stand at a pickup stop, choose it in the list and tap "Save my current location as this stop".
3. Repeat for every stop (the list moves to the next stop automatically, and saved stops show a check mark).

Saved coordinates go in `data/stop-coords.json` and survive server restarts. Until a stop is saved, students still see the schedule and the live bus, just not the distance to that stop.

## What students see

- Pick a route and their own pickup stop. The choice is remembered on that phone.
- The scheduled pickup time and the "be there by" time (10 minutes earlier, as the college note says).
- The live bus on the map, how fresh the position is, its speed, and the distance and a rough ETA to their stop.
- The route's stops on the map, and the full stop list with times.

## Use it on real phones

Phone browsers only give GPS to secure pages, so the driver page must be opened through `https://`:

1. **Deploy to an HTTPS host that runs Node.js** (Render, Railway, Fly.io and similar). Set `DRIVER_KEY` there. Check the host's current free-tier limits, and note that its disk may be wiped on redeploy, which would erase `stop-coords.json` (back it up).
2. **Or use a tunnel for a quick demo.** Run `node server.js`, then expose port 3000 with Cloudflare Tunnel or ngrok and open the https link on the phone.

## Try it on one laptop (no GPS needed)

In Chrome DevTools, open More tools, then Sensors, and set a location on the driver tab. Open the student page in another tab to watch the bus move.

## Files

| File | Job |
| --- | --- |
| `server.js` | Receives positions, keeps the newest one per route, pushes updates to students, stores stop coordinates |
| `data/routes.json` | The 8 routes, buses, stops and times |
| `public/driver.html` | Route and key, start and stop trip, GPS sending, stop-location setup |
| `public/student.html` | Map, route and stop picker, schedule, distance and ETA |

API: `GET /api/routes`, `GET /api/buses`, `GET /api/stream` (live updates), and key-protected `POST /api/location`, `/api/stop`, `/api/stop-location`.

## Limits of this prototype

- **Live positions are kept in memory.** A restart clears them (stop coordinates are saved), and there is no trip history yet. Next step: a database.
- **A web page can lose GPS when the screen locks.** The driver page asks the phone to keep the screen awake, but a proper mobile app with background location (Flutter or React Native) is the reliable fix.
- **One shared driver key.** Fine for a demo. Next step: a login per driver, and per-bus keys.
- **No rate limiting.** Add it before exposing the server publicly.
- **ETA is rough.** Straight-line distance and recent speed, not road routing, and it does not know which stops the bus has already passed.
- **Map tiles and libraries load from the internet** (unpkg, OpenStreetMap). OpenStreetMap's public tile servers suit light use only.
