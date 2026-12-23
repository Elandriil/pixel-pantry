Pixel Pantry server for Windows
===============================

What you need
-------------
- This PC and the TV on the same home network (not a guest network).
- A TV with Android TV or Google TV (Android 9 or newer) with the Pixel Pantry
  TV app on it.
- Videos in folders on this PC: .mkv .mp4 .m4v .avi .webm .ts .mov .wmv
  files. They are played as they are; nothing is converted.

First run
---------
1. If you got a zip, extract the whole zip first (right-click, Extract All).
   Then copy the "win" folder anywhere (for example C:\PixelPantry). Nothing
   works from inside the zip.
2. Double-click "Start Pixel Pantry.vbs" (hides the console window). Double-clicking
   PixelPantry.exe directly also works but shows a console window. Keep
   ffprobe.exe in the same folder. From then on the server starts with
   Windows by itself (admin page, Settings, "Start with Windows"; on by
   default, switch it off to stop that).
3. If Windows SmartScreen warns about an unknown publisher, choose
   "More info" -> "Run anyway".
4. When Windows Firewall asks, allow access on PRIVATE networks. This is
   needed so the TV can reach the server.
5. A tray icon appears near the clock. Right-click it for "Open admin page",
   "Rescan now", "Open log folder" and "Quit".
6. Open http://localhost:8765/admin in a browser on this PC (or tray menu,
   "Open admin page"). The page opens only on this PC and only with that
   address: not from another computer, and not with the PC's network address.
   The first time it shows "Setup" with four steps. "Skip setup" is fine:
   everything in it is also in the menu, for later.
7. "Choose your folders": click "Add a folder", say what is in it (TV shows,
   Anime or Movies), then pick the folder. "Or paste a path" lets you type
   one, for example D:\Media\tv. Add as many as you like (D:\Media\movies,
   D:\October movies, ...). Only these folders are read, so downloads
   elsewhere are ignored. A folder inside another library folder is refused.
   Each folder is saved at once and checked for files by itself.
8. "Turn on posters and descriptions": create a free account at
   https://www.themoviedb.org, go to Settings -> API, and paste the "API Read
   Access Token" or the v3 API key into "Your TMDB key". "Check and save"
   tests the key before it is saved.
9. "Connect your TV": open Pixel Pantry on the TV. It finds this PC by
   itself and asks once for the 6-digit TV code shown in this step. The code
   is also on Home, under "Connect a TV".
10. "Subtitle search (optional)": create an account at
    https://www.opensubtitles.com, create an API consumer key, then enter the
    key, your username and password and click "Save".
11. Click "Finish setup". The library fills in as titles are matched; Home
    shows how far it is.

The admin page afterwards
-------------------------
- Home: whether everything is running, the TV code, and "Check for new
  files". New files are also noticed by themselves a few seconds after they
  land in a library folder, and at every start. "Get a new code" makes a new
  TV code and disconnects every TV until it enters the new one.
- Library folders: add, move or remove folders. Removing a folder leaves the
  files on the disk.
- Needs a look: titles that could not be matched, or were matched with
  doubt. Pick the right one there.
- Missing episodes: the episodes of your shows that have aired but are not on
  this PC and that you have not watched, per show, as ranges such as
  S02E05-E08. Nothing from before the first episode you ever had is listed.
  A show whose episodes you all watched and deleted still lists the ones
  that aired since; a show deleted without anything watched is not listed.
  "Copy" copies a show's list, "Ignore" hides a show (it moves to "Ignored
  shows", where "Watch again" brings it back), and "Check now" asks again at
  once. The list also updates by itself after every scan and every hour. The
  TV's show page has a line about it as well.
- Posters & subtitles: the TMDB key and the OpenSubtitles account.
- Settings: "Start with Windows", "Keep this computer awake while the TV is
  in use", the port, and "Quit server".
- Help & logs: the addresses the TV can use, the versions, and the activity
  log ("Only problems" hides the rest, "Copy" copies it for a helper).

Files
-----
- Data (database, images, settings) lives in the "data" folder next to the exe.
- Log file: data\logs\server.log (tray menu: "Open log folder"). When it
  grows past 5 MB it is renamed server.log.1 and a new one starts.
- To update, quit the server (tray menu, "Quit"), replace PixelPantry.exe
  with the new one and start it again. Keep the "data" folder.
- The TV app updates itself after that: the exe carries the current TV app,
  and the TV offers "Update available" the next time it is opened. The first
  time, Android asks once to allow Pixel Pantry to install apps.
- "Keep this computer awake while the TV is in use" (Settings, "Sleep"; on
  by default): the PC does not go to sleep while the TV app is in use, and
  sleeps normally again about 15 minutes after the TV stops. A film left
  paused is covered only until the TV's screensaver starts.
- Port: 8765. Settings, "Port" changes it; the change needs a restart (quit
  and start again), and the admin page's address changes with it.
- To stop the server: tray menu "Quit", or Settings, "Quit server". Start
  it again with "Start Pixel Pantry.vbs".

Subtitles and deleting from the TV app
--------------------------------------
- A subtitle downloaded from the TV (OpenSubtitles) is saved next to the
  video as <video name>.en.srt.
- Deleted files go to the Recycle Bin. Deleting a show removes its whole
  folder when every video in it belongs to that show. Network shares and
  removable drives (USB disks, SD cards) have no Recycle Bin, so deleting
  media stored there is refused ("Cannot move to Recycle Bin: ... is on a
  network or removable drive") and nothing is deleted. Delete those files in
  Explorer instead.

If the TV cannot find the server
--------------------------------
- The TV and this PC must be on the same Wi-Fi / LAN (not a guest network).
- Check the Windows Firewall rule for PixelPantry.exe allows PRIVATE networks
  (Windows Security -> Firewall -> Allow an app through firewall).
- Make sure the network is set to "Private" in Windows network settings.
- Type the address on the TV by hand: "Change server" on the TV (or the TV
  app's Settings, "Server address", "Change..."), then the address shown on
  the admin page under Help & logs, for example 192.168.1.20:8765 (numbers
  and the port only, no http://).
