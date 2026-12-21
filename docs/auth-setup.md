# Authentication and Sessions for PCGL DACO

PCGL DACO relies on an OIDC Provider to perform authentication for all users. When users Logon in the DACO UI, they will be redirected to the OIDC provider to authenticate. This uses the OIDC Authorization Code flow.

Following successful authentication, their user identity and relevant access tokens will be stored on the server in session data. Session data is kept mostly private to the API server, but a summary of User display and role information is available for use by the UI. The UI will use this information to display the user's name, and determine which pages they should have access to.

## Logon Authorization Flow

```mermaid
sequenceDiagram
	participant ui as UI
	participant api as Server
	participant auth as OIDC Provider

	%% Note over ui,api: Initiate Logon by requesting Authorize URL
	ui->>+api: GET /logon - Initiate Logon sequence
	api->>-ui: HTTP 302 Redirect to OIDC Provider
	ui->>+auth: GET /authorize?redirect_url=/api/auth/token
	ui<<->>auth: OIDC Provider and User complete Authentication
	auth->>-ui: On successful authentication - HTTP 302 Redirect to <br/>/api/auth/token?code={{code}}
	ui->>+api: Receive redirect with auth code
	api->>+auth: Request User ID and Tokens<br/>/oauth2/token<br/>(query params client_id, client_secret, code)
	auth->>-api: Confirm Authentication, return Tokens
	api->>+auth: Request user info<br/>/oauth2/userinfo<br/>(Basic Authentication with accessToken)
	auth->>-api: Confirm Authentication, return Tokens
	api->>api: Update session with user information
	api->>-ui: Redirect to user dashboard
```

## User Self-Enrolment Flow

```mermaid
sequenceDiagram
	participant user
    participant ui
    participant COmanage
    participant CILogon

	user->>ui: Clicks "Self-Enrol" link
	ui->>+COmanage: /registry - Self Enrolment "PCGL DACO" Flow
	Note over COmanage: User provide name and email address
	COmanage-->>user: Sends invitation email with verification link
	COmanage->>-ui: /login/error?code=SELF_REGISTRATION_SENT
	user->>+COmanage: Opens COmanage invitation page
    alt Accept
        COmanage->>+CILogon: Redirects user for authentication
        user-->>CILogon: Logs in via CILogon
        CILogon->>-ui: Redirects back to UI home page
        ui->>user: Displays home page (login successful)
    else Deny
		COmanage->>+CILogon: Redirects user for authentication
        user-->>CILogon: Logs in via CILogon
		CILogon->>-COmanage: Redirects to error page
    end
```

## Dependencies

In order to run the authentication flow, an OIDC provider is required. Additionally, a private client needs to be registered with the provider and the client_id and client_secret be added to the DACO API configuration.

- cilogon client setup
- redirect url

## Auth for Developers

For those running this software from the source, an OIDC Provider is not currently included through the docker-compose dependencies nor the default [`.env.schema`](../../apps/api/.env.schema). For this reason, the API can be run with auth disabled (the default configuration value).

The env property `ENABLE_AUTH` needs to be set to `true` in order for the authentication endpoints to function. If auth is enabled, the complete set of auth configuration variables will be required to be set for the API to startup.

## Sessions

After logging in, the server fetches User identity and permission data from the OIDC provider. This information is stored on the server in session data. The session data is [stored in a Valkey instance](#session-storage).

Sessions have a default lifespan set to 30 minutes. Session lifespan is extended by any user interaction with the DACO API server, which will be most page interactions on the DACO website.

Each session has a unique session token that is exchanged with the user agent through a secure, http-only cookie.

A session is created on every interaction with the API, even for anonymous users that have not authenticated.

Sessions are used to store information about the user that is logged in. After a user logs in, their access tokens and user information is stored on the server for use by the DACO application.

Session data is removed completely when the user logs out.

### Keeping the session alive

After login, the session holds the user's OIDC tokens. The DACO API calls the PCGL AuthZ service with the **refresh token** as Bearer token: to load the user's information (`/user/me`), grant or revoke DAC authorizations, etc. The refresh token expires after 30 minutes, so it is renewed before then **while the user is active**. After 30 minutes of inactivity it expires and the user must log in again.

The renewal happens in one place, `POST /api/auth/user/refresh` (`refreshSessionUser` on the API):

1. The UI calls it while a user is logged in (`UserProvider`):

   - when the app opens, and each time the window regains focus;
   - on each click (including buttons activated with Enter or Space, and forms submitted with Enter), at most once every `VITE_SESSION_KEEPALIVE_INTERVAL_MS` (default 5 minutes). Reading, scrolling or typing alone does not count.

   Nothing is called while the user is inactive.

2. The API skips the call when the user was refreshed less than `SESSION_USER_REFRESH_INTERVAL_MS` ago (default 1 minute), and returns the user from the session.
3. Otherwise the API gets new tokens from the OIDC provider with the refresh token, stores them in the session, then reloads the user's groups and `dac_authorizations` from AuthZ with the new refresh token.

Every other call to AuthZ, such as approve and revoke, uses the tokens in the session as they are. While the user is active they are never older than about `VITE_SESSION_KEEPALIVE_INTERVAL_MS` + `SESSION_USER_REFRESH_INTERVAL_MS`. When the user comes back after a period of inactivity, their first click or returning to the tab (e.g. the click that opens the approve dialog) refreshes the session right away, before they can act with tokens that may have expired.

How the two intervals relate:

- `VITE_SESSION_KEEPALIVE_INTERVAL_MS` + `SESSION_USER_REFRESH_INTERVAL_MS` must stay well below 30 minutes, or the tokens can expire while the user is active.
- `VITE_SESSION_KEEPALIVE_INTERVAL_MS` should be longer than `SESSION_USER_REFRESH_INTERVAL_MS`: a shorter value sends requests that the API answers from the session without renewing anything.

The OIDC provider does not invalidate the previous refresh token when it issues a new one, so renewals that overlap (e.g. several tabs) are safe.

#### Errors from AuthZ

`fetchAuthZResource` handles two errors from AuthZ:

- **403 Forbidden**: the `X-Service-Token` has expired (`ServiceTokenError`). A new service token is requested and the request retried.
- **401 Unauthorized**: AuthZ rejected the user's token, most likely because it has expired. The response is returned without retrying: the rejected token is the refresh token, which the OIDC provider will not renew either. Renewing the tokens before they expire, as described above, is what prevents it.

#### When the session expires

When the user's tokens cannot be renewed, the session ends. This happens when the OIDC provider rejects the refresh token as invalid (`400` with `"error": "invalid_token"`, usually because it has expired), and also when the provider cannot be used (e.g. it cannot be reached, or answers with an unexpected error):

- The API logs the user out (`resetSession`) and `/api/auth/user/refresh` answers `401 Unauthorized`.
- In the UI, any `401` from the API while a user is logged in (`FetchClient` → `sessionExpiry` → `useSessionManager`) clears the cached user and their data, shows a "Your session has expired" notice and sends the user to the home page, where they can log in again.

This happens after 30 minutes without a click or a return to the tab: the app was not open, the computer was asleep, or the user only read, scrolled or typed. The user sees the notice on their next click or return to the tab. While the user stays active the session is renewed for as long as the OIDC provider allows.

### Session Config

- Secret rotation
- max age
  - should be as long as oidc refresh token (or longer)

### Session Storage

Sessions are managed by [`express-session`](https://www.npmjs.com/package/express-session) library. The session data is stored in [Valkey](https://valkey.io/). Valkey is an open-source successor to Redis, forked from the Redis code base and compatible with the existing Redis client libraries. It is an in-memory, key-value data store that works well for fast data storage and retrieval, such as with user session data.

An instance of valkey is configured to run in the project [docker-compose](../../docker-compose.yml) file. The provided developer setup instructions will run this dependency.

Sessions do not interact with the Postgres DB.

### Interacting with Session Data on the API

- session middleware
  - valkey client
- accessing session info on req.session
- setting session structure in session middleware
  - keep root level session properties as optional (since the default session is empty)

The ExpressJS server uses the express-session middleware on all requests. This results in session information being available with every request.

### Interacting with User Data on the UI

- user endpoint
- user role (anonymous, applicant, dac member, )
- protected routes

By default, session information is not availabe to the UI. It is only available on the server.

Some of the user data is required by the UI in order to determine if the user has access to specific pages. For this purpose, the endpont `/api/auth/user` is available to retrieve user information. This User data endpoint **does not return all session info**, it only provides visibility into a select set of user information that is safe for interaction with the browser. This includes 
