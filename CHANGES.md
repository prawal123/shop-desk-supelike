# Offline conversion
- Kept the original HTML, CSS and main application screens.
- Replaced Supabase Auth, database, storage and Edge Function calls with a local IndexedDB adapter.
- Removed Supabase package and GitHub secrets requirement.
- Attendance photos are stored in IndexedDB on this device.
- Added first-run local administrator credentials in README.


### Photo handling
Opening and closing photos are captured for the WhatsApp share flow only. The app does not upload or save these photos in its local database. Attendance records retain employee, time, and WhatsApp share status; photos should be viewed in the WhatsApp group.
