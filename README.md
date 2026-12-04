# ShopDesk Offline

This version keeps the original ShopDesk screens and workflows, but replaces Supabase with on-device IndexedDB storage.

## First sign-in
Default local administrator:
- Email: `admin@shopdesk.local`
- Password: `ShopDesk@123`

Change this password after first sign-in by managing local account credentials (or ask for a password-change screen to be added). This account exists only on this device.

## Data behaviour
- Employees, attendance, breaks, sales, targets and photos are stored locally on this device.
- No Supabase project, API keys, server, or internet connection is required.
- Employees sign in on the same device using the local email/password created by the administrator.
- Data does not sync between phones. Export/backup is not included in this minimal conversion; make regular device backups before relying on it for records.
- Clearing app storage or uninstalling the app can delete local data.

## Run/build
```bash
npm install
npm run dev
npm run build
npx cap add android
npx cap sync android
```


### Photo handling
Opening and closing photos are captured for the WhatsApp share flow only. The app does not upload or save these photos in its local database. Attendance records retain employee, time, and WhatsApp share status; photos should be viewed in the WhatsApp group.
