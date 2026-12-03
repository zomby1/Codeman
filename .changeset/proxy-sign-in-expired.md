---
'aicodeman': patch
---

Behind an authenticating proxy, an open page whose proxy sign-in has ended now says "Your sign-in has expired" with a "Sign in again" button, instead of reporting that the server cannot be reached and retrying forever. The page reloads only when the button is pressed, and asks first if unsent or unsaved text would be lost. While the message shows, the page's routine background requests pause, and while the page is visible it checks once a minute whether you signed in again in another tab.
