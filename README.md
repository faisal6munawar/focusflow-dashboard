# FocusFlow Dashboard

A private dashboard for the FocusFlow employee hours tracker. Static site,
hosted on GitHub Pages, reading and writing a Google Sheet through an Apps
Script web app.

## How it is protected

This repo is public, but it contains **no data and no passwords**.

The page is an empty shell until the server accepts a password. Both
passwords live in the **Config** tab of the private Google Sheet:

| Setting | What it does |
|---|---|
| `Admin Password` | Full control — add and remove employees, change hours, approve tasks |
| `Viewer Password` | Can see everything, cannot change anything |

The role is decided **inside the Apps Script**, not in this page. Editing the
JavaScript here does not grant write access: every write re-checks the
password server-side and refuses anything that is not the admin one.

## Setup

1. In the Google Sheet, open the **Config** tab and fill in `Admin Password`
   and `Viewer Password`.
2. Check that `ENDPOINT` in `config.js` matches your Apps Script web app URL
   (the one ending in `/exec`).
3. In this repo: **Settings → Pages → Source: deploy from branch `main`,
   folder `/ (root)`**.

The dashboard appears at `https://faisal6munawar.github.io/focusflow-dashboard/`.

## Files

| File | Purpose |
|---|---|
| `index.html` | Page shell and login |
| `style.css` | All styling |
| `app.js` | Everything else — API calls, views, timelines, admin actions |
| `config.js` | The only file you edit: the endpoint and refresh interval |

## Notes

- Data refreshes every 45 seconds; the live dot is accurate to about 30.
- Nothing is cached between sessions beyond the password, which is kept in
  `sessionStorage` and cleared when the browser closes.
