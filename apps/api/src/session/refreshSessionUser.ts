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

import { authConfig } from '@/config/authConfig.ts';
import { refreshUserSession } from '@/external/oidcAuthNClient.ts';
import { getUserInformation } from '@/external/pcglAuthZClient.ts';
import BaseLogger from '@/logger.js';
import { convertToSessionAccount, convertToSessionDacAuthorizations } from '@/utils/aliases.ts';
import { type AsyncResult, failure, success } from '@/utils/results.ts';
import type { SessionAccount, SessionUser } from '@pcgl-daco/validation';
import { type Request } from 'express';

const logger = BaseLogger.forModule('refreshSessionUser');

/**
 * Uses the session refresh token to get new user tokens from the OIDC provider and stores them in the session.
 *
 * The new tokens are stored because they come with a new 30 minute expiry: this is what keeps the session alive.
 * The provider does not invalidate the previous refresh token, so concurrent renewals are safe.
 *
 * When the tokens cannot be renewed the caller must log the user out (`resetSession`).
 *
 * @param session - The request session
 * @returns the new session account. Fails with SESSION_EXPIRED when the provider answers that the refresh token has
 * expired, and with SYSTEM_ERROR when the session has no account or the provider could not renew the tokens
 * (e.g. it cannot be reached).
 */
const refreshSessionAccount = async (
	session: Request['session'],
): AsyncResult<SessionAccount, 'SESSION_EXPIRED' | 'SYSTEM_ERROR'> => {
	const { account } = session;
	if (!account) {
		return failure('SYSTEM_ERROR', 'The session has no user tokens to renew.');
	}

	const tokenResponse = await refreshUserSession(authConfig, { refreshToken: account.refreshToken });
	if (!tokenResponse.success) {
		if (tokenResponse.error === 'TOKEN_EXPIRED') {
			logger.info(`The user tokens can no longer be renewed: the session has expired.`);
			return failure('SESSION_EXPIRED', 'The session has expired. The user must log in again.');
		}
		logger.error(`Unable to refresh the user tokens: ${tokenResponse.message}`);
		return failure('SYSTEM_ERROR', tokenResponse.message);
	}

	const refreshedAccount = convertToSessionAccount(tokenResponse.data);
	if (!refreshedAccount.success) {
		logger.error(`Unable to store the refreshed user tokens: ${refreshedAccount.message}`);
		return failure('SYSTEM_ERROR', refreshedAccount.message);
	}

	session.account = refreshedAccount.data;
	session.save();

	return success(refreshedAccount.data);
};

/**
 * Reloads the information of the logged in user (groups, dac_authorizations and other properties) from the AuthZ service
 * and updates the session.
 *
 * The session user is only populated at login, so changes made afterwards (e.g. dac_authorizations granted when an
 * application is approved, or group membership changes) are not visible until the user is refreshed.
 *
 * - Returns undefined when there is no logged in user, or when the user tokens cannot be renewed (expired, or the OIDC
 *   provider cannot be reached): the caller must then log the user out (`resetSession`).
 * - Skips AuthZ when the user was refreshed less than `refreshIntervalMs` ago.
 * - Otherwise renews the user tokens with the OIDC provider first, then loads the user from AuthZ.
 * - When AuthZ cannot be reached the session user is returned unchanged, to be retried on the next call.
 *
 * @param session - The request session
 * @param refreshIntervalMs - Minimum time between two reloads of the session user from the AuthZ service
 * @param now - Current time in milliseconds
 */
export const refreshSessionUser = async (
	session: Request['session'],
	refreshIntervalMs: number,
	now: number = Date.now(),
): Promise<SessionUser | undefined> => {
	const { user, account, userRefreshedAt } = session;

	if (!user || !account) {
		return undefined;
	}

	if (userRefreshedAt !== undefined && now - userRefreshedAt < refreshIntervalMs) {
		return user;
	}

	// AuthZ is called with the refresh token as Bearer: it is the token AuthZ accepts, and it expires after 30 minutes.
	// Renew the user tokens before calling AuthZ. This is the only renewal: once AuthZ rejects the refresh token as
	// expired, the OIDC provider rejects it too, so there is nothing to retry with.
	// Any failure to renew the session will log the user out, also when the OIDC provider cannot be reached: the session is only kept
	// while its tokens can be renewed.
	const renewedAccount = await refreshSessionAccount(session);
	if (!renewedAccount.success) {
		return undefined;
	}
	const bearerToken = renewedAccount.data.refreshToken;

	const pcglAuthzResponse = await getUserInformation(bearerToken);

	if (!pcglAuthzResponse.success) {
		logger.error(`Unable to refresh the session user from the AuthZ service: ${pcglAuthzResponse.message}`);
		return user;
	}

	const refreshedUser: SessionUser = {
		...user,
		...pcglAuthzResponse.data,
		dacAuthorizations: convertToSessionDacAuthorizations(pcglAuthzResponse.data),
	};

	session.user = refreshedUser;
	session.userRefreshedAt = now;
	session.save();

	return refreshedUser;
};
