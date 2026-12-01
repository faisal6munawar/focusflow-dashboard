/**
 * The only thing you ever edit in this repo.
 *
 * ENDPOINT is your Apps Script web app URL — the same /exec address the
 * desktop app uses. It is safe for this to be public: it hands out nothing
 * without the dashboard password, which is checked on Google's side.
 *
 * If you redeploy the script as a NEW VERSION the URL stays the same, so
 * this file should not need changing again.
 */
window.FOCUSFLOW_CONFIG = {
  ENDPOINT: 'https://script.google.com/macros/s/AKfycbwCttpLrnwHjOyB67NsW7uR6iGx0ZhEhIVODGhkfhotgwAFQcZyU5fQ5IQhblcTI09x6A/exec',

  // How often the dashboard re-reads the sheet, in seconds.
  REFRESH_SECONDS: 45
};
