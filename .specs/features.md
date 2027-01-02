# Feature Overview

> Written from the user's perspective — what you can do, not how it's built.
> Updated: 2026-06-10

---

## 1. Home Page

### System Mode Selector
**Status**: available

Switch the system between named modes (Morning, Day, Evening, Night, etc.) by tapping a pill chip. The active mode scrolls into view automatically. Mode icons are shown from the configured icon set.

### Room Cards with Scene Control
**Status**: available

See all rooms at a glance, each with environmental data (lux, temperature, last motion). Tap a scene button inside a room card to activate or deactivate it instantly. The default scene for the current mode is visually marked. Scene buttons are filtered to the current mode and current season.

### Quick Actions
**Status**: available

Three one-tap buttons at the top:
- **All Off**: turns off all devices and clears all active scenes in every room
- **Nighttime**: activates the nighttime scene set (excludes configured rooms)
- **Guest Night**: a gentler nighttime mode that keeps guest room accessible

### MTA Subway Status
**Status**: available

Colour-coded status card (green/orange/red) for all configured subway stops. Collapsed view shows the catchable train's line, station, and minutes away. Expand to see each stop individually with walk-time-aware messaging. Colour coding accounts for your walk time to the station.

### Weather Card
**Status**: available

Current outdoor temperature, weather description, humidity, and wind speed. Temperature displays in your configured unit. Only shown when weather data is available.

### Music Controls (3-button row)
**Status**: available

When speakers are configured, a three-button row replaces the single mute button:
- **Speakers** — navigates to the Sonos page for full playback management
- **Play / Pause** — plays or pauses all speakers simultaneously (icon-only, universally recognised)
- **Mute / Unmute** — mutes or unmutes all speakers simultaneously (icon-only)

When speakers are set up but none of them answers (switched off, asleep, or on another network), the row is replaced by "Speakers can't be reached", naming each speaker and asking you to check they're switched on and on the same Wi-Fi as Home Fairy. **Try again** looks for them straight away (about ten seconds when nothing answers) and says what it found. When at least one answers, the row shows as normal, with no message. The tile follows the speakers live, so one coming back shows without a reload. With no Sonos set up at all, the tile stays hidden.

### Auto / Manual Room Toggle
**Status**: available

Switch any room between Auto (motion-driven automation) and Manual mode directly from the room card. A lock icon appears when the room is locked by night mode.

### Night Lock Controls
**Status**: available

When night mode has locked rooms, a button appears to unlock all rooms, returning them to normal operation.

### Hushing Home
**Status**: available

A single-tap button on the home screen activates Hushing Home. When active, a single global scene (configured in Settings) runs across all rooms and all motion-triggered scene changes are paused — every room is locked. Deactivate with the same button to resume normal automation. If no scene has been configured, the button navigates to Settings to set one up.

---

## 2. Rooms

### Room List
**Status**: available

Browse all rooms with counts of lights, devices, and sensors. See the current active scene and automation mode. Tap through to room detail.

### Create Room
**Status**: available

Create a new room via a dialog. Lights and automation can be configured after creation.

### Reorder Rooms
**Status**: available

Tap **Reorder rooms** under the list to open a sheet from the bottom of the screen, drag each room by its handle, then tap **Done** to save or **Cancel** to leave the order as it was. The Home page's section editor uses the same sheet.

- Keyboard and screen reader: opening the sheet moves focus to Cancel, Tab stays inside it, and Escape closes it. While it is closed it is out of the Tab order and hidden from screen readers (since January 2027; before that, Tab could land on its hidden Cancel and Done buttons).

---

## 3. Room Detail

### Room Configuration
**Status**: available

Edit the room's name, choose an icon from the icon picker, set display order, and toggle auto mode.

### Assign Lights
**Status**: available

Assign LIFX lights to the room. Supports single and multi-select mode. Identify a light by flashing it before adding. Shows which lights are already assigned elsewhere.

### Assign Devices
**Status**: available

Assign Hubitat devices (switches, dimmers, sensors) to the room with multi-select. Each device has a "Keep on" shield toggle to protect it from All Off commands.

### Room Intelligence Panel
**Status**: available

Per-room analytics: current energy draw from linked Kasa plugs, energy cost estimates, battery levels of room sensors, temperature trend, and hourly activity pattern as a chart.

### Scene Management
**Status**: available

View all scenes assigned to the room, filter by mode, activate/deactivate scenes, and see the default scene per mode.

### Sonos Auto-Play Rules
**Status**: available

Add auto-play rules that trigger Sonos playback on motion. Choose a favourite, podcast feed, or "continue what's playing." Each rule is triggered by **either** a mode (fires while that mode is active) **or** a local time-of-day window (fires whenever motion lands inside it) — never both. Days of the week are an optional refinement on either basis. Configure trigger conditions and a `max_plays` limit; mode rules reset their counter on each mode change, time/day rules reset at local midnight. Schedule evaluation uses your configured timezone from Settings.

### Sensor List
**Status**: available

View all sensors assigned to the room with their current readings (temperature, lux, battery, motion).

---

## 4. Scenes

### Scene List with Multiple Views
**Status**: available

Browse scenes in four views:
- **By Room**: scenes grouped in collapsible room accordions with mode filter chips
- **Active**: only currently active scenes
- **Recent**: scenes sorted by last activation time
- **Stale**: scenes not activated in 90+ days

### Search Scenes
**Status**: available

Search across all scenes by name, tag, room, or mode. Works across all tabs.

### Create Scene
**Status**: available

Create a new scene and go directly to the editor.

---

## 5. Scene Editor

### Scene Metadata
**Status**: available

Edit name, choose an icon, assign to rooms and modes, and manage tags.

### Light Configuration
**Status**: available

Add LIFX lights with per-light control: power, brightness, colour (hue + saturation), colour temperature (Kelvin). Live preview applies changes to the physical bulb while editing.

### Device Commands
**Status**: available

Add commands for Hubitat devices, Twinkly lights, Fairy devices, and Kasa smart plugs. Configure on/off/dim levels per device, grouped by room.

A Fairy Strip (micro-devices code) gets the strip's own presets (Morning, Afternoon, Evening, TV, White, Rainbow), a colour of your own, and brightness; the strip may limit brightness to stay within its power supply. The longer DotStar strips on the older code keep on/off and brightness.

### Scene Settings
**Status**: available

- **All Off on Activate**: optionally turn off all other devices in the room
- **Mode Change**: optionally change system mode when scene activates
- **Scene Timer**: auto-transition to another scene after a duration
- **Chain Scene**: immediately trigger another scene on activation
- **Seasonal Range**: restrict scene to a date range (e.g., Dec 1 – Jan 6 for holidays)

### Activate / Deactivate
**Status**: available

Toggle scene on/off directly from the editor, with activation count.

### Duplicate and Delete
**Status**: available

Copy a scene to create a modified variant. Delete with confirmation.

---

## 6. Devices

### Unified Device List
**Status**: available

All device types in one place: LIFX lights, Hubitat devices, Kasa plugs, Twinkly, Fairy, and Sonos speakers. Each shows on/off state and room assignment.

### Filtering and Grouping
**Status**: available

Filter by type (All, Lights, Switches, Twinkly, Fairy, Kasa, Sensors, Sonos, Deactivated). Group by room or by type.

### Search and Quick Controls
**Status**: available

Search devices by name. Toggle lights and Kasa plugs on/off directly from the list.

### Deactivated Devices
**Status**: available

Devices marked as unreachable are excluded from scenes and automations. View them in the Deactivated filter tab.

### Add Fairy Strip
**Status**: available

Add one of the owner's Pico strips from the Devices page without knowing its address: Home Fairy searches the network and lists the strips it finds, each with Wave hello (a three-second rainbow) to tell which is which, and the strips already added. Pick one, name it, put it in a room. Enter an address instead for the longer DotStar strips, which the search does not find; Home Fairy works out which code the board runs. Once a strip has answered, Home Fairy knows it by its network card, so if its address changes it finds it again by itself.

---

## 7. Device Detail

### Device Overview
**Status**: available

View label, type, status, and room assignment. Rename inline.

A fairy strip also has Strip settings: its name, address and board code, with Wave hello. Renaming a strip carries the new name into its room and its scenes.

### At-a-Glance Insights
**Status**: available

Current power draw with comparison to average, battery level with drain chart, temperature trend, share of total home energy, and daily cost estimate.

### Historical Charts
**Status**: available

Interactive time-series charts for power, energy, battery, temperature, and lux. Period selector: 1d, 7d, 30d, 90d, 1y. Over/under average badges.

### Device Attributes
**Status**: available

Every attribute reported by the device, formatted with units. Key attributes highlighted.

### Deactivate / Reactivate
**Status**: available

Deactivate an unreachable device to remove it from automations. Reactivate when connectivity is restored. Run a connectivity check first.

---

## 8. LIFX Light Detail

### Light Controls
**Status**: available

View colour, brightness, connectivity. Toggle power. Adjust brightness with slider.

### Deactivate / Reactivate
**Status**: available

Same deactivation workflow as other devices, with connectivity check.

---

## 9. Insights Dashboard

### Attention Bar
**Status**: available

Prioritised alerts: critical battery levels, device anomalies, system warnings. Auto-expands when critical items are present.

### Energy Card
**Status**: available

Total home power draw and estimated cost. Ranked device list with per-device power, over/under-average badges, and cost estimates. Expand any device for a historical chart with period selector.

### Battery Card
**Status**: available

Fleet health summary (healthy/low/critical). Per-device battery with colour-coded progress bars. Expand for drain trend charts.

### Environment Card
**Status**: available

Outdoor weather alongside indoor environment data per room. Temperature outlier rooms flagged. Links to room detail.

### Activity Card
**Status**: available

Motion activity patterns across rooms — which rooms are most active and when.

### Sun and Mode Card
**Status**: available

Current system mode, sun schedule (sunrise, sunset, related events), active sun phase.

### Progressive Disclosure
**Status**: available

Each section is collapsible. Sections auto-expand when they contain actionable items. Users can manually override.

---

## 10. Sonos Setup

### Speaker Discovery and Room Mapping
**Status**: available

View all discovered Sonos speakers with playback state and connection status. Map speakers to rooms. Link Kasa plugs for energy tracking.

Home Fairy talks to the speakers itself, on the home network: it finds them by multicast (as the Sonos app does), falls back to their last known addresses and then a scan of the network, and learns which speakers play together from the speakers themselves. Where multicast is blocked, `SONOS_SPEAKER_HOSTS` in the server's `.env` names speakers to try first. When no speaker answers, this screen says to check they are switched on and on the same network as Home Fairy.

---

## 11. Sonos Speaker Detail

### Playback Controls
**Status**: available

View playback state (Playing/Paused/Stopped). Play, pause, skip, adjust volume with live slider and mute toggle.

### Auto-Play Rules
**Status**: available

Create rules that play music on motion. Supports Sonos favourites, podcast feeds, and "continue what's playing." Each rule's trigger basis is **Mode XOR Time window** — either a mode the rule fires while in, or a local time-of-day window the rule fires within, but never both. Days of the week are an optional refinement on top. Configure trigger conditions and a `max_plays` limit; mode rules reset their counter on each mode change, time/day rules reset at local midnight. Schedule evaluation uses your configured timezone from Settings.

---

## 12. Sonos Playback Management (`/sonos`)

### Speaker Cards with Playback Controls
**Status**: available

Per-speaker cards showing now-playing information (album art, track title, artist) with playback state badge (Playing / Paused / Stopped). Each card has Play/Pause, Stop (when active), and Change Music buttons.

### Music Selection
**Status**: available

Tap "Change music" on a speaker card to open a bottom sheet with the Favourite Selector. Browse by content type (Radio, Playlists, Podcasts, Albums, etc.). Selecting a favourite plays it on that speaker immediately.

### Volume Control
**Status**: available

Per-speaker volume slider (horizontal, debounced). Master volume slider at the top adjusts all speakers to the same level simultaneously.

### Tab Navigation
**Status**: available

Three tabs: Now Playing, Browse, and Favourites. Each tab is accessible via the bottom nav bar with an icon and label.

### Now Playing Tab
**Status**: available

Speaker cards showing now-playing information (album art, track title, artist) with playback state badge (Playing / Paused / Stopped). Each card has Play/Pause, Stop (when active), and Change Music buttons. Master volume slider at the top adjusts all speakers simultaneously. Per-speaker volume sliders (horizontal, debounced) are shown on each card.

When some speakers aren't answering, one line above the cards names them, with **Try again**. When none answer, the tab says "Speakers can't be reached" straight away, naming them, instead of waiting for each speaker to time out.

### Browse Tab
**Status**: available

Browse and search for music across multiple sources from a single screen. A horizontal source filter strip lets you narrow to a specific source: NAS/Pi local library (by genre), Spotify playlists, Sonos Radio, and Sonos Favourites. An "All" view shows a preview of each source. A search bar at the top finds content across all selected sources. Tap any item to play it on the active speaker.

Leaving Browse and coming back within the same session (via the Browse nav link, or the "Change music" / "Browse music" buttons on speaker cards) resumes at the exact location you left — the same source filter, search query, and, if you had drilled into a playlist, album, or artist, the same detail page. Because the Sonos nav tabs (Playing / Browse / Favourites / Insights) behave like a tab bar from here on, pressing Back after resuming into Browse returns you to the previous step of your browse session rather than the Now Playing page you briefly peeked at.

### Favourites Tab
**Status**: available

A user-curated list of favourite tracks, albums, playlists, and radio stations drawn from any source. Tap to play instantly. Drag to reorder. Add items from the Browse tab. Remove items with a swipe or long-press. Source badges indicate where each item comes from (NAS, Spotify, Radio, Sonos).

### Fairylist Whole-List Queueing
**Status**: available

Every Fairylist row (and the Fairylist detail header) has a menu with whole-list actions: "Add to queue" appends every track to the speaker's queue, and "Play next" slots them all in straight after the current track. Tracks that can't be queued (such as radio streams) are skipped, and the confirmation message tells you how many were skipped.

### Fairylist Play (Replaces the Queue, Undoable)
**Status**: available

Tapping Play on a Fairylist replaces the speaker's queue with the full list and starts playing. Because that wipes whatever was queued, a 5-second undo snackbar appears — tap Undo and your previous queue is put back exactly as it was. If the queue was already empty, you just get a plain confirmation.

### One-Tap Queue Clear with Undo
**Status**: available

The inline "Up next" header on the Now Playing page has a Clear button that empties the speaker's queue immediately — the old confirmation dialogue is gone. A 5-second undo snackbar appears instead; tap Undo to restore the cleared tracks. The full queue view's Clear button behaves the same way.

### Add to Queue / Play Next Across Sources
**Status**: available

"Add to queue" and "Play next" now work for both Spotify and NAS items, including playlists saved from the queue. Radio stations can't sit on a Sonos queue, so those options aren't offered on radio rows.

---

## 13. Kasa Device Management

### Device List and Controls
**Status**: available

All Kasa smart plugs with on/off state, signal strength, and device type. Toggle power. Rename devices. Trigger network scan for new devices.

---

## 13. Watch View

### Minimal Scene Control
**Status**: available

Optimised for Apple Watch and wearables. Large touch targets. See all rooms, tap into a room, activate or deactivate scenes. Quick actions (All Off, Nighttime) available.

---

## 14. Authentication and Access

### Role-Based Access
**Status**: available

Three user roles with different permissions:
- **Manager**: Full access to all features and settings. Can manage users, create access links, promote/demote roles.
- **Resident**: Full access to home control (rooms, scenes, devices, dashboard). Sees a personal Account page instead of Settings. Can change their own password.
- **Guest**: Temporary access to home control. No account management or settings access. Session auto-expires based on the duration set by the manager.

### Login
**Status**: available

Email and password sign-in with session cookies (30-day expiry, daily refresh). Cookie-cached sessions for fast page loads. A successful sign-in goes straight to the page you were heading for. On a development server, a database with no users gets a dev admin (see PROJECT_SPEC, Development server).

### Access Links and QR Codes
**Status**: available

Managers generate shareable links from Settings > Account > Access Links. Two modes:
- **Guest link**: Pick a name and session duration (1 hour, 24 hours, weekend, 1 week). Set a device limit. Shows a QR code and copyable URL. Guest scans or taps — instantly logged in, no password needed. Session auto-expires.
- **Resident link**: Pick a name. Single-use. Recipient opens the link, sets up their own account (name, email, password), becomes a permanent household member.

Personalised invite pages with randomised welcome messages using the person's name. Fun, warm copy that rotates ("The fairies have been expecting you, Sarah"). Gradient sparkle branding on the entry screen.

### Link Previews (iMessage / WhatsApp)
**Status**: available

Invite links render rich previews when shared via messaging apps. Server-side Open Graph meta injection with personalised titles ("A little magic awaits you") and descriptions ("Sarah, tap to enter your smart home"). Custom share image with fairy branding.

### User Management (Manager only)
**Status**: available

From Settings > Account:
- View all household members with role badges (Manager, Resident, Guest)
- Add new users with name, email, password
- Reset any user's password
- Promote a Resident to Manager or demote a Manager to Resident
- Remove users
- Create and revoke access links

### Change Password
**Status**: available

Any logged-in user (Manager or Resident) can change their own password from their account page. Requires current password confirmation. Minimum 8 characters.

---

## 15. Settings

### Preferences
**Status**: available

- Theme: Light, Dark, or System
- Temperature unit: Celsius or Fahrenheit
- Energy rate and currency symbol for cost estimates

### Location and Locale Settings
**Status**: available

Set latitude, longitude, timezone and locale from the UI. Drives auto-play schedule gating, sun-tracking, and weather queries. Migrated from `.env`. Until latitude and longitude are set, automatic sun modes are paused (the log says so once) and the server runs on; saving a location starts them straight away.

### Hubitat Settings
**Status**: available

Configure Hubitat base URL, API token, and webhook secret from the UI. Test connection in-place. Migrated from `.env`.

### LIFX Settings
**Status**: available

Configure the LIFX API token from the UI. Test connection in-place. Migrated from `.env`.

### OpenWeather Settings
**Status**: available

Configure the OpenWeather API key from the UI. Test connection uses your saved location. Migrated from `.env`. Note: distinct from the Weather Indicator display section.

### Spotify Settings
**Status**: available

Configure Spotify Client ID and Client Secret from the UI. The Redirect URI is derived from your public base URL (also set here) and shown read-only with a Copy button — paste it into the Spotify developer console under "Redirect URIs". Test connection runs a client-credentials grant. Migrated from `.env`.

The **Spotify developer app** card is a one-time setup, so once the public base URL, Client ID and Client Secret are saved it folds down to one line marked "Set up"; press it to open and change anything. Until then it is open and marked "Not set up yet". Saving it leaves it open for the rest of that visit, so you can test the connection.

### Spotify reconnect
**Status**: available

When Spotify refuses Home Fairy's saved sign-in, every Spotify screen (Browse tabs, detail pages, search results) and Settings says "Spotify needs you to sign in again" with one Reconnect Spotify button, never a Retry that cannot help. Reconnecting replaces the old sign-in, so there is no Disconnect step. Every Connect and Reconnect button goes through Spotify's sign-in and back to the page it was pressed on, where a message says it worked, was cancelled, or did not finish. A replacement refresh token from Spotify is kept, and the reason for a refused renewal is logged.

### Music (Sonos)
**Status**: available

Check Sonos connection status. Configure global auto-play defaults.

### Modes and Schedule
**Status**: available

Create, rename, delete modes with cascade safety. Add time-based triggers (with day-of-week) or sun-event triggers. Configure night mode room exclusions.

### Public Transport
**Status**: available

Add MTA subway stops with station search, direction, and walk time. Configure a LIFX light as a physical colour indicator (green/orange/red).

### Weather
**Status**: available

Configure a LIFX light to reflect weather conditions using customisable colours per condition. Test and reset to defaults.

### System
**Status**: available

- Hubitat sync
- LIFX connection status
- Active scene timers with cancel controls
- Data management: view metrics, delete history by age/source
- System health: version, uptime, database status
- System logs with category filtering

---

## 16. User Action Tracking

### Scene Attribution
**Status**: available

Every scene tracks who created it, who last edited it, and who last activated it. The Scenes list's Recent tab shows "Activated by [Name] · time ago". The Scene Editor displays creator and last modifier metadata, plus a Recent Activity timeline showing the last 10 actions on that scene.

### Fairy Queen System Identity
**Status**: available

Legacy and automated content (motion-triggered scenes, timer activations, pre-existing scenes) is attributed to the Fairy Queen — the system's original spirit. Her name appears as a linked emerald-coloured link wherever it's shown; tapping it navigates to a whimsical profile page at `/fairy-queen` with sparkle effects, fun facts, stats, and a timeline of her recent enchantments. Other user names are displayed as plain text (not linked).

### User Action Audit Log
**Status**: available

A `user_actions` table records who performed what action (create, update, delete, activate, deactivate) on which entity (currently scenes, extensible to rooms, devices, etc.). Queryable via `GET /api/user-actions` with optional filters for entity type, entity ID, and user ID.

---

## 17. Releasing to the Pi

### Release from Code Fairy
**Status**: built, waiting on Docker Fairy's SSH host (docker-fairy #420, code-fairy #421)

Press **Release** in Code Fairy and home-fairy goes to the Raspberry Pi in seven steps.
- It checks the Pi first: it answers, its Node is new enough for the release, and nobody has edited files on it by hand.
- It tags what the Pi runs now, so there is a way back, and moves `main` forward.
- It copies the Pi's database (the last 5 copies are kept on the Pi), and tries any database change on a copy first.
- It then deploys, and confirms the app serves with every table still there.
- Until a release has gone all the way through once, a press is a check: it runs only the first and last steps, changes nothing, and passes when the app the Pi serves now answers. What is not live yet (the new commit) is listed, not failed on.

Each Release uses a key Docker Fairy makes for that run, after your passkey, and it stops working within minutes. No lasting key to the Pi is kept anywhere. Until Docker Fairy's SSH host is in place, a Release stops at its first step and nothing changes.

### Check the Pi
**Status**: available

`bash deploy-to-pi.sh --check` reports, without changing anything:
- the Pi's Node version, and whether it meets the server's floor;
- whether a C++ toolchain (make, g++, python3) is installed;
- the PM2 apps' state;
- the commit the Pi runs.

It runs from your Mac, or from an agent in a production session you open in Code Fairy.

### Deploy to another Pi from the Mac
**Status**: available

`PI_HOST=bog-witch@home-fairy.local bash deploy-to-pi.sh` deploys to (or, with `--check`, checks) a Pi other than the queen Pi. The same files serve every Pi: nothing in them names a user's home. A Release from Code Fairy ignores `PI_HOST` and goes only to the address its key is for.
