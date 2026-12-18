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

import axios from 'axios';
import urlJoin from 'url-join';

import { type AuthConfig } from '@/config/authConfig.js';
import BaseLogger from '@/logger.js';
import { type AsyncResult, failure, success } from '@/utils/results.js';
import {
	type OIDCTokenResponse,
	oidcTokenResponseSchema,
	type OIDCUserInfoResponse,
	oidcUserInfoResponseSchema,
} from '@pcgl-daco/validation';

const logger = BaseLogger.forModule('oidcAuthClient');

const OIDC_SCOPE = `openid profile email org.cilogon.userinfo offline_access`;

/**
 * OIDC Authorization Flow Step 1
 * This is a redirection to the OIDC provider /authorize endpoint
 *  */
export const getOidcAuthorizeUrl = (authConfig: AuthConfig, onSuccessRedirectUrl: string) => {
	const params = new URLSearchParams({
		client_id: authConfig.AUTH_CLIENT_ID,
		response_type: `code`,
		scope: OIDC_SCOPE,
		redirect_uri: onSuccessRedirectUrl,
	});
	return urlJoin(authConfig.AUTH_PROVIDER_HOST, `/authorize?${params.toString()}`);
};

/**
 * OIDC Authorization Flow Step 2
 * Exchange the authorization code for user tokens.
 */
export const exchangeCodeForTokens = async (
	authConfig: AuthConfig,
	{ code, redirectUrl }: { code: string; redirectUrl: string },
): AsyncResult<OIDCTokenResponse, 'SYSTEM_ERROR'> => {
	const oauth2TokenUrl = urlJoin(authConfig.AUTH_PROVIDER_HOST, `/oauth2/token`);
	const params = {
		code,
		client_id: authConfig.AUTH_CLIENT_ID,
		client_secret: authConfig.AUTH_CLIENT_SECRET,
		grant_type: 'authorization_code',
		redirect_uri: redirectUrl,
	};

	try {
		const tokenResponse = await axios.get(oauth2TokenUrl, { params });
		const parsedTokenResponse = oidcTokenResponseSchema.safeParse(tokenResponse.data);
		if (!parsedTokenResponse.success) {
			logger.error(`OIDC Provider returned tokens with unexpected format`, parsedTokenResponse.error.message);
			return failure('SYSTEM_ERROR', `Token response has unexpected format.`);
		}
		return success(parsedTokenResponse.data);
	} catch (error) {
		logger.error(`Unexpected error exchanging auth code for tokens.`, error);
		return failure('SYSTEM_ERROR', `Unable to retrieve user tokens from OIDC provider`);
	}
};

export const getUserInfo = async (
	authConfig: AuthConfig,
	accessToken: string,
): AsyncResult<OIDCUserInfoResponse, 'SYSTEM_ERROR'> => {
	try {
		const userResponse = await axios.get(urlJoin(authConfig.AUTH_PROVIDER_HOST, `/oauth2/userinfo`), {
			headers: { Authorization: `Bearer ${accessToken}` },
		});
		const parsedUserinfoResponse = oidcUserInfoResponseSchema.safeParse(userResponse.data);
		if (!parsedUserinfoResponse.success) {
			logger.debug(`Userinfo response has unexpected format.`, parsedUserinfoResponse.error);
			return failure('SYSTEM_ERROR', 'Unable to retrieve user info from OIDC Provider.');
		}
		return success(parsedUserinfoResponse.data);
	} catch (error) {
		// This could be an error for invalid access token, but there is no different error handling
		// we'll just log the result and return a system error
		logger.error(`Unexpected error occurred fetching OIDC User Info.`, error);
		return failure('SYSTEM_ERROR', 'Unable to retrieve user info from OIDC Provider.');
	}
};

/**
 * Refreshes the user session using the given refresh token.
 * @param authConfig Authentication configuration
 * @param refreshToken Refresh token to use for refreshing the session
 * @returns Refreshed token response. Fails with INVALID_TOKEN when the provider rejects the refresh token as invalid
 * (most likely expired), and with SYSTEM_ERROR when the provider could not be used (e.g. unreachable).
 */
export const refreshUserSession = async (
	authConfig: AuthConfig,
	{ refreshToken }: { refreshToken: string },
): AsyncResult<OIDCTokenResponse, 'INVALID_TOKEN' | 'SYSTEM_ERROR'> => {
	const oauth2RefreshUrl = urlJoin(authConfig.AUTH_PROVIDER_HOST, `/oauth2/token`);
	const params = {
		refresh_token: refreshToken,
		client_id: authConfig.AUTH_CLIENT_ID,
		client_secret: authConfig.AUTH_CLIENT_SECRET,
		grant_type: 'refresh_token',
		scope: OIDC_SCOPE,
	};

	try {
		const tokenResponse = await axios.get(oauth2RefreshUrl, { params });
		const parsedTokenResponse = oidcTokenResponseSchema.safeParse(tokenResponse.data);

		if (!parsedTokenResponse.success) {
			logger.error(
				`OIDC Provider returned tokens for refresh request with unexpected format: ${parsedTokenResponse.error.message}`,
			);
			return failure('SYSTEM_ERROR', 'Token response from refresh request has unexpected format.');
		}
		return success(parsedTokenResponse.data);
	} catch (error: unknown) {
		// The provider answers 400 `{"error": "invalid_token", "error_description": "token expired"}` once the
		// refresh token has expired
		const oauthErrorBody = axios.isAxiosError(error) ? error.response?.data : undefined;
		if (oauthErrorBody?.error === 'invalid_token') {
			logger.info(
				`OIDC Provider rejected the refresh token: ${oauthErrorBody.error} ${oauthErrorBody.error_description ?? ''}`,
			);
			return failure('INVALID_TOKEN', 'The OIDC provider rejected the refresh token as invalid.');
		}
		logger.error(`Unexpected error using refresh_token to retrieve user tokens.`, error);
		return failure('SYSTEM_ERROR', 'Unable to refresh user session from OIDC provider.');
	}
};
