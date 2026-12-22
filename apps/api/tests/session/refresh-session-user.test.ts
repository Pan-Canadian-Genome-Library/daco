/*
 * Copyright (c) 2025 The Ontario Institute for Cancer Research. All rights reserved
 *
 * This program and the accompanying materials are made available under the terms of
 * the GNU Affero General Public License v3.0. You should have received a copy of the
 * GNU Affero General Public License along with this program.
 *  If not, see <http://www.gnu.org/licenses/>.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY
 * EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES
 * OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT
 * SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT,
 * INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED
 * TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS;
 * OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER
 * IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN
 * ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */

import assert from 'node:assert';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { refreshSessionUser } from '@/session/refreshSessionUser.ts';
import type { SessionAccount, SessionUser } from '@pcgl-daco/validation';
import axios, { AxiosError, type AxiosResponse } from 'axios';
import { type Request } from 'express';

type TestSession = Pick<Request['session'], 'user' | 'account' | 'userRefreshedAt'> & {
	cookie: { expires: Date };
	save: () => void;
	touch: () => void;
};

const START_TIME = 1_000_000;

// The AuthZ client keeps its service token between tests, so every issued service token gets a unique name
let issuedServiceTokens = 0;
const SESSION_USER_REFRESH_INTERVAL_MS = 60_000;
const SESSION_MAX_AGE = 30 * 60_000;

const staleAuthorization = {
	studyId: 'study1',
	startDate: '2026-01-01T00:00:00.000Z',
	endDate: '2026-02-01T00:00:00.000Z',
};
const freshAuthorization = {
	studyId: 'study2',
	startDate: '2026-10-01T00:00:00.000Z',
	endDate: '2027-10-01T00:00:00.000Z',
};

const testUser: SessionUser = {
	userId: 'pcgl-1',
	sub: 'sub-1',
	givenName: 'Test',
	familyName: 'User',
	emails: [{ address: 'test.user@oicr.on.ca', type: 'official' }],
	siteAdmin: false,
	dataAdmin: false,
	isPcglDac: false,
	studyAuthorizations: { editableStudies: [], readableStudies: [] },
	dacAuthorizations: [staleAuthorization],
	groups: [],
	dacoAdmin: false,
	dacChair: [],
	dacMember: [],
};

const testAccount: SessionAccount = {
	idToken: 'id-token',
	accessToken: 'access-token',
	refreshToken: 'refresh-token',
	refreshTokenIat: 1,
	refreshTokenLifetime: 1800,
};

describe('refreshSessionUser', () => {
	// What the mocked AuthZ service returns for /user/me
	let authZDacAuthorizations: { study_id: string; start_date: string; end_date: string }[];
	let authZStatus: number;
	// Bearer tokens AuthZ rejects with 401, as an expired user token
	let expiredBearerTokens: Set<string>;
	// Service tokens AuthZ rejects with 403, as an expired service token
	let expiredServiceTokens: Set<string>;
	let oidcRefreshFails: boolean;
	// Refresh tokens the OIDC provider answers have expired
	let expiredRefreshTokens: Set<string>;
	let userInfoCalls: number;
	let userInfoBearerTokens: string[];
	let lastServiceToken: string;
	let serviceTokenCalls: number;
	let oidcRefreshCalls: number;
	let saveCalls: number;
	// Seconds the session store would keep the session for, at each save: it deletes the session at 0 or less
	let savedStoreTtls: number[];
	let session: TestSession;

	const jsonResponse = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

	const refresh = (now: number) =>
		refreshSessionUser(session as unknown as Request['session'], SESSION_USER_REFRESH_INTERVAL_MS, now);

	beforeEach(() => {
		authZDacAuthorizations = [
			{
				study_id: freshAuthorization.studyId,
				start_date: freshAuthorization.startDate,
				end_date: freshAuthorization.endDate,
			},
		];
		authZStatus = 200;
		expiredBearerTokens = new Set();
		expiredServiceTokens = new Set();
		oidcRefreshFails = false;
		expiredRefreshTokens = new Set();
		userInfoCalls = 0;
		userInfoBearerTokens = [];
		serviceTokenCalls = 0;
		oidcRefreshCalls = 0;
		saveCalls = 0;
		savedStoreTtls = [];
		session = {
			user: { ...testUser },
			account: { ...testAccount },
			userRefreshedAt: START_TIME,
			// The expiry loaded from the store is only rewritten by a save: past the first SESSION_MAX_AGE it is stale
			cookie: { expires: new Date(Date.now() - 60_000) },
			save: () => {
				saveCalls++;
				// As connect-redis computes the TTL
				savedStoreTtls.push(Math.ceil((session.cookie.expires.getTime() - Date.now()) / 1000));
			},
			touch: () => {
				session.cookie.expires = new Date(Date.now() + SESSION_MAX_AGE);
			},
		};

		// OIDC provider token endpoint: each refresh returns a new token set
		mock.method(axios, 'get', async (url: string, config?: { params?: { refresh_token?: string } }) => {
			if (!url.endsWith('/oauth2/token')) {
				throw new Error(`Unexpected axios call in test: ${url}`);
			}
			oidcRefreshCalls++;
			if (oidcRefreshFails) {
				throw new Error('OIDC provider unavailable');
			}
			if (expiredRefreshTokens.has(config?.params?.refresh_token ?? '')) {
				const response = {
					status: 400,
					data: { error: 'invalid_token', error_description: 'token expired' },
				} as AxiosResponse;
				throw new AxiosError('Request failed with status code 400', '400', undefined, undefined, response);
			}
			return {
				data: {
					access_token: `access-token-${oidcRefreshCalls}`,
					refresh_token: `refresh-token-${oidcRefreshCalls}`,
					refresh_token_iat: oidcRefreshCalls + 1,
					refresh_token_lifetime: 1800,
					id_token: `id-token-${oidcRefreshCalls}`,
				},
			};
		});

		mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);

			if (url.endsWith('/verify')) {
				serviceTokenCalls++;
				issuedServiceTokens++;
				return jsonResponse({ token: `test-service-token-${issuedServiceTokens}` });
			}

			if (url.endsWith('/user/me')) {
				userInfoCalls++;
				const headers = new Headers(init?.headers);
				const bearer = headers.get('Authorization')?.replace('Bearer ', '') ?? '';
				userInfoBearerTokens.push(bearer);
				lastServiceToken = headers.get('X-Service-Token') ?? '';

				if (expiredServiceTokens.has(headers.get('X-Service-Token') ?? '')) {
					return jsonResponse({ error: "<class 'auth.ServiceTokenError'> Service token is not valid" }, 403);
				}
				if (expiredBearerTokens.has(bearer)) {
					return jsonResponse({ title: 'Unauthorized', detail: 'The token has expired', status: 401 }, 401);
				}
				if (authZStatus !== 200) {
					return jsonResponse({ message: 'AuthZ failure' }, authZStatus);
				}
				return jsonResponse(
					{
						userinfo: { emails: testUser.emails, pcgl_id: testUser.userId, site_admin: false, data_admin: false },
						study_authorizations: { editable_studies: [], readable_studies: [] },
						dac_authorizations: authZDacAuthorizations,
						groups: [],
					},
					200,
				);
			}

			throw new Error(`Unexpected fetch call in test: ${url}`);
		});
	});

	afterEach(() => {
		mock.restoreAll();
	});

	it('returns undefined and does not call AuthZ when there is no logged in user', async () => {
		session.user = undefined;

		const result = await refresh(START_TIME + SESSION_USER_REFRESH_INTERVAL_MS);

		assert.strictEqual(result, undefined);
		assert.strictEqual(userInfoCalls, 0);
	});

	it('returns undefined when the session has no account to call AuthZ with', async () => {
		session.account = undefined;

		const result = await refresh(START_TIME + SESSION_USER_REFRESH_INTERVAL_MS);

		assert.strictEqual(result, undefined);
		assert.strictEqual(userInfoCalls, 0);
	});

	it('loads the latest dac_authorizations from AuthZ and saves them in the session', async () => {
		const now = START_TIME + SESSION_USER_REFRESH_INTERVAL_MS;

		const result = await refresh(now);

		assert.ok(result);
		assert.deepStrictEqual(result.dacAuthorizations, [freshAuthorization]);
		assert.deepStrictEqual(session.user?.dacAuthorizations, [freshAuthorization]);
		assert.strictEqual(session.userRefreshedAt, now);
		// Saved once for the renewed user tokens, once for the refreshed user
		assert.strictEqual(saveCalls, 2);
		// The rest of the session user is left as it was
		assert.strictEqual(result.userId, testUser.userId);
		assert.deepStrictEqual(result.emails, testUser.emails);
	});

	it('removes dac_authorizations that are no longer in AuthZ (e.g. a revoked application)', async () => {
		authZDacAuthorizations = [];

		const result = await refresh(START_TIME + SESSION_USER_REFRESH_INTERVAL_MS);

		assert.ok(result);
		assert.deepStrictEqual(result.dacAuthorizations, []);
	});

	it('does not call AuthZ again within the refresh interval', async () => {
		const result = await refresh(START_TIME + SESSION_USER_REFRESH_INTERVAL_MS - 1);

		assert.ok(result);
		assert.deepStrictEqual(result.dacAuthorizations, [staleAuthorization]);
		assert.strictEqual(userInfoCalls, 0);
		assert.strictEqual(saveCalls, 0);
	});

	it('refreshes when the session user has never been refreshed', async () => {
		session.userRefreshedAt = undefined;

		const result = await refresh(START_TIME);

		assert.ok(result);
		assert.deepStrictEqual(result.dacAuthorizations, [freshAuthorization]);
		assert.strictEqual(userInfoCalls, 1);
	});

	it('refreshes again once the interval has passed since the last refresh', async () => {
		const firstRefresh = START_TIME + SESSION_USER_REFRESH_INTERVAL_MS;
		await refresh(firstRefresh);
		assert.strictEqual(userInfoCalls, 1);

		await refresh(firstRefresh + 1);
		assert.strictEqual(userInfoCalls, 1);

		await refresh(firstRefresh + SESSION_USER_REFRESH_INTERVAL_MS);
		assert.strictEqual(userInfoCalls, 2);
	});

	it('returns the session user unchanged, to be retried on the next call, when AuthZ fails', async () => {
		authZStatus = 500;

		const result = await refresh(START_TIME + SESSION_USER_REFRESH_INTERVAL_MS);

		assert.ok(result);
		assert.deepStrictEqual(result.dacAuthorizations, [staleAuthorization]);
		assert.strictEqual(session.userRefreshedAt, START_TIME);
		// Only the renewed user tokens are saved
		assert.strictEqual(saveCalls, 1);
	});

	it('renews the user tokens before calling AuthZ and stores them in the session', async () => {
		await refresh(START_TIME + SESSION_USER_REFRESH_INTERVAL_MS);

		assert.strictEqual(oidcRefreshCalls, 1);
		assert.deepStrictEqual(userInfoBearerTokens, ['refresh-token-1']);
		assert.deepStrictEqual(session.account, {
			idToken: 'id-token-1',
			accessToken: 'access-token-1',
			refreshToken: 'refresh-token-1',
			refreshTokenIat: 2,
			refreshTokenLifetime: 1800,
		});
	});

	it('saves the session with a fresh expiry, so the store keeps it', async () => {
		await refresh(START_TIME + SESSION_USER_REFRESH_INTERVAL_MS);

		// Saved once for the renewed user tokens, once for the refreshed user
		assert.strictEqual(savedStoreTtls.length, 2);
		assert.ok(
			savedStoreTtls.every((ttl) => ttl > 0),
			`expected positive TTLs, got ${savedStoreTtls}`,
		);
	});

	it('does not renew the user tokens within the refresh interval', async () => {
		await refresh(START_TIME + SESSION_USER_REFRESH_INTERVAL_MS - 1);

		assert.strictEqual(oidcRefreshCalls, 0);
		assert.deepStrictEqual(session.account, testAccount);
	});

	it('renews the service token and retries when AuthZ answers 403', async () => {
		// Load a service token, then have AuthZ reject it as expired
		session.userRefreshedAt = undefined;
		await refresh(START_TIME);
		expiredServiceTokens.add(lastServiceToken);
		userInfoCalls = 0;
		const serviceTokenCallsBefore = serviceTokenCalls;

		const result = await refresh(START_TIME + SESSION_USER_REFRESH_INTERVAL_MS);

		assert.ok(result);
		assert.deepStrictEqual(result.dacAuthorizations, [freshAuthorization]);
		assert.strictEqual(userInfoCalls, 2);
		assert.strictEqual(serviceTokenCalls - serviceTokenCallsBefore, 1);
	});

	it('returns the session user unchanged, without retrying, when AuthZ answers 401', async () => {
		expiredBearerTokens.add('refresh-token-1');

		const result = await refresh(START_TIME + SESSION_USER_REFRESH_INTERVAL_MS);

		assert.ok(result);
		assert.deepStrictEqual(result.dacAuthorizations, [staleAuthorization]);
		assert.strictEqual(session.userRefreshedAt, START_TIME);
		// The tokens are renewed once, before calling AuthZ
		assert.strictEqual(oidcRefreshCalls, 1);
		assert.strictEqual(userInfoCalls, 1);
	});

	it('reports an expired session when the OIDC provider rejects the refresh token as invalid', async () => {
		expiredRefreshTokens.add(testAccount.refreshToken);

		const result = await refresh(START_TIME + SESSION_USER_REFRESH_INTERVAL_MS);

		assert.strictEqual(result, undefined);
		// The session is left for the caller to reset
		assert.strictEqual(session.userRefreshedAt, START_TIME);
		assert.strictEqual(userInfoCalls, 0);
	});

	it('keeps the user logged in, without extending the session, when the OIDC provider cannot be reached and the refresh token is still valid', async () => {
		oidcRefreshFails = true;
		const now = START_TIME + SESSION_USER_REFRESH_INTERVAL_MS;
		// Issued a minute ago, with a 30 minute lifetime
		session.account = {
			...testAccount,
			refreshTokenIat: Math.floor((now - 60_000) / 1000),
			refreshTokenLifetime: 1800,
		};

		const result = await refresh(now);

		assert.deepStrictEqual(result, testUser);
		// Not extended: nothing is stored and AuthZ is not called
		assert.strictEqual(session.userRefreshedAt, START_TIME);
		assert.strictEqual(saveCalls, 0);
		assert.strictEqual(userInfoCalls, 0);
	});

	it('reports an expired session, without calling AuthZ, when the OIDC provider cannot be reached and the refresh token has expired', async () => {
		oidcRefreshFails = true;
		const now = START_TIME + SESSION_USER_REFRESH_INTERVAL_MS;
		// Issued 31 minutes ago, with a 30 minute lifetime
		session.account = {
			...testAccount,
			refreshTokenIat: Math.floor((now - 31 * 60_000) / 1000),
			refreshTokenLifetime: 1800,
		};

		const result = await refresh(now);

		assert.strictEqual(result, undefined);
		// The session is left for the caller to reset
		assert.strictEqual(session.userRefreshedAt, START_TIME);
		assert.strictEqual(userInfoCalls, 0);
	});
});
