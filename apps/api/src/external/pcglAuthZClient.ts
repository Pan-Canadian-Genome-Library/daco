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
import BaseLogger from '@/logger.ts';
import { AsyncResult, failure, success } from '@/utils/results.ts';
import {
	authZAddDacAuthorizationsResponse,
	authzGroupResponseValidation,
	authZRemoveDacAuthorizationsResponse,
	authZUserInfo,
	ServiceTokenResponse,
	type AuthZAddDacAuthorizationsResponse,
	type AuthZRemoveDacAuthorizationsResponse,
	type PCGLAuthZUserInfoResponse,
} from '@pcgl-daco/validation';
import urlJoin from 'url-join';
import { fetchWithRetry } from './fetchWithRetry.ts';

const logger = BaseLogger.forModule('authZClient');

let serviceToken: string | undefined = undefined;

const formatDateAsYYYYMMDD = (date: Date): string => {
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, '0');
	const day = String(date.getDate()).padStart(2, '0');
	return `${year}-${month}-${day}`;
};

const addDaysToDateString = (dateString: string, days: number) => {
	const date = new Date(dateString);
	date.setDate(date.getDate() + days);
	return formatDateAsYYYYMMDD(date);
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Function to fetch AuthZ serviceToken to append to header requirement X-Service-Token
 */
export const refreshAuthZServiceToken = async () => {
	const { AUTHZ_ENDPOINT, AUTHZ_SERVICE_UUID, AUTHZ_SERVICE_ID } = authConfig;

	try {
		const url = urlJoin(AUTHZ_ENDPOINT, `/service/${AUTHZ_SERVICE_ID}/verify`);

		const response = await fetchWithRetry(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({
				service_uuid: AUTHZ_SERVICE_UUID,
			}),
		});
		if (!response.ok) {
			throw new Error(`Failed to fetch service token with status ${response.status}`);
		}
		const tokenResponse = await response.json();

		const validatedAuthZData = ServiceTokenResponse.safeParse(tokenResponse);
		if (!validatedAuthZData.success) {
			throw new Error(`Malformed token response`);
		}

		serviceToken = validatedAuthZData.data.token;
	} catch (error) {
		throw new Error(`${error}`);
	}
};

/**
 * Function to perform fetch requests to AUTHZ service.
 * It uses a retry mechanishm
 *
 * @param resource endpoint to query from authz
 * @param token authorization token as Bearer - No token passed will remove Authorization header entirely
 * @param options optional additional request configurations for the fetch call
 *
 * A 403 response means the service token has expired: a new one is requested before retrying.
 * A 401 response means AuthZ rejected the user's token (most likely expired): it is returned as is, retrying would fail
 * the same way.
 * The user's tokens are renewed by `refreshSessionUser` before they expire.
 */
export const fetchAuthZResource = async (resource: string, token?: string, options?: RequestInit) => {
	const { AUTHZ_ENDPOINT, AUTHZ_SERVICE_ID, AUTHZ_FETCH_RETRIES, AUTHZ_FETCH_RETRY_DELAY_MS } = authConfig;
	/**
	 * Internal function that does the work of fetching the resource from AuthZ.
	 * We will need to retry this if this is rejected due to an expired serviceToken.
	 */
	async function _fetchFromAuthZ() {
		const url = urlJoin(AUTHZ_ENDPOINT, resource);
		const headers = new Headers({
			'Content-Type': 'application/json',
			'X-Service-ID': `${AUTHZ_SERVICE_ID}`,
			'X-Service-Token': `${serviceToken}`,
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		});

		try {
			// We do not require to retry automatically the fetch here, since the request depends on refreshing the service token before retrying.
			return await fetch(url, { headers, ...options });
		} catch (error) {
			throw new Error(`Something went wrong fetching authz service. ${error}`);
		}
	}

	// If the serviceToken doesn't exist, then call refresh service token
	if (serviceToken === undefined) {
		await refreshAuthZServiceToken();
	}

	// Retry mechanism for authz requires to refresh the service token before retrying the fetch call
	let attempt = 0;
	while (true) {
		try {
			const response = await _fetchFromAuthZ();

			// AuthZ answers 403 when the X-Service-Token has expired (ServiceTokenError): refresh it and retry.
			const isServiceTokenExpired = response.status === 403;
			// 5xx responses are unexpected, retry it.
			const isServerError = response.status >= 500;

			if ((isServiceTokenExpired || isServerError) && attempt < AUTHZ_FETCH_RETRIES) {
				if (isServiceTokenExpired) {
					logger.info(`[AUTHZ]: ${resource} returned 403. Refreshing the service token before retrying.`);
					await refreshAuthZServiceToken();
				}

				attempt++;
				await sleep(AUTHZ_FETCH_RETRY_DELAY_MS);
				continue;
			}

			return response;
		} catch (error) {
			if (attempt >= AUTHZ_FETCH_RETRIES) {
				throw new Error(`Something went wrong fetching AuthZ service: ${String(error)}`);
			}

			attempt++;
			await sleep(AUTHZ_FETCH_RETRY_DELAY_MS);
		}
	}
};
export const getUserInformation = async (
	accessToken: string,
): AsyncResult<PCGLAuthZUserInfoResponse, 'SYSTEM_ERROR' | 'FORBIDDEN' | 'NOT_FOUND'> => {
	try {
		const response = await fetchAuthZResource('/user/me', accessToken);

		if (response.status === 404) {
			// A "404 Not Found" response is returned when the user is not registered.
			// Attempt to reload user information from the AuthZ service in case the user was just registered.
			await reloadAuthZService();

			logger.warn(`[AUTHZ]: User not found in PCGL AuthZ service.`);
			return failure('NOT_FOUND', 'User not found in PCGL AuthZ service.');
		}

		const res = await response.json();

		const validatedAuthZData = authZUserInfo.safeParse(res);

		if (!validatedAuthZData.success) {
			logger.error(
				`[AUTHZ]: Could not validate AuthZ response. The response did not match the expected format.
`,
				validatedAuthZData.error,
			);
			return failure('SYSTEM_ERROR', 'Unable to retrieve user information from the PCGL AuthZ service.');
		}

		return success(validatedAuthZData.data);
	} catch (error) {
		logger.error(`[AUTHZ]: Unexpected error while getting user info from the AuthZ service.`, error);
		return failure('SYSTEM_ERROR', `Error contacting the PCGL Authorization Service.`);
	}
};

/**
 * Function to Add dac_authorizations to study in the AuthZ service
 * @returns the AuthZ response when the dac_authorizations were added, otherwise failure with SYSTEM_ERROR
 */
export const addDacAuthorizations = async ({
	applicantEmail,
	applicationId,
	approverAccessToken,
	collaboratorEmails,
	studyId,
}: {
	applicantEmail: string;
	applicationId: string;
	approverAccessToken: string;
	collaboratorEmails: string[];
	studyId: string;
}): AsyncResult<AuthZAddDacAuthorizationsResponse, 'SYSTEM_ERROR'> => {
	const { APPROVED_PERMISSION_EXPIRES_IN_DAYS } = authConfig;

	const today = formatDateAsYYYYMMDD(new Date());

	try {
		const response = await fetchAuthZResource(`/study/${studyId}/dac_authorizations`, approverAccessToken, {
			method: 'POST',
			body: JSON.stringify({
				application_id: applicationId,
				applicant_email: applicantEmail,
				collaborator_emails: collaboratorEmails,
				start_date: today,
				end_date: addDaysToDateString(today, APPROVED_PERMISSION_EXPIRES_IN_DAYS),
			}),
		});

		if (!response.ok) {
			const responseText = await response.text();
			const message = `Failed to add dac_authorizations to study '${studyId}'`;
			logger.error('[AUTHZ]:', message, `Status: ${response.status}, Message: ${responseText}`);
			return failure('SYSTEM_ERROR', message);
		}

		const res = await response.json();

		const resultAddDacAuthorizations = authZAddDacAuthorizationsResponse.safeParse(res);
		if (!resultAddDacAuthorizations.success) {
			const message = `AuthZ service returned unexpected response when adding dac_authorizations to study ${studyId}`;
			logger.error(`[AUTHZ]: ${message}`, JSON.stringify(res));
			return failure('SYSTEM_ERROR', message);
		}

		if (resultAddDacAuthorizations.data.error.length > 0) {
			// this means Authz returned 200 OK but with some errors, we consider this as a failure.
			const message = `Failed to add dac_authorizations to study '${studyId}' for some collaborators`;
			logger.error('[AUTHZ]:', message, JSON.stringify(resultAddDacAuthorizations.data.error));
			return failure('SYSTEM_ERROR', message);
		}

		return success(resultAddDacAuthorizations.data);
	} catch (error) {
		const message = `Unexpected error while adding dac_authorizations to study ${studyId}`;
		logger.error('[AUTHZ]:', message, error);
		return failure('SYSTEM_ERROR', message);
	}
};

/**
 * Function to remove the dac_authorizations of an application from a study in the AuthZ service
 * A 404 from AuthZ (already removed) is treated as success so removal can be safely retried
 * @returns the AuthZ response when the dac_authorizations were removed, otherwise failure with SYSTEM_ERROR
 */
export const removeDacAuthorizations = async ({
	applicationId,
	accessToken,
	collaboratorEmails,
	studyId,
}: {
	applicationId: string;
	accessToken: string;
	collaboratorEmails: string[];
	studyId: string;
}): AsyncResult<AuthZRemoveDacAuthorizationsResponse, 'SYSTEM_ERROR'> => {
	try {
		const response = await fetchAuthZResource(`/study/${studyId}/dac_authorizations`, accessToken, {
			method: 'DELETE',
			body: JSON.stringify({
				application_id: applicationId,
				collaborator_emails: collaboratorEmails,
			}),
		});

		// AuthZ returns 404 when the dac_authorizations were already removed, which is the desired end state
		if (response.status === 404) {
			logger.warn(
				'[AUTHZ]:',
				`No dac_authorizations found for application '${applicationId}' in study '${studyId}'. Treating as already removed.`,
			);
			return success({ success: [], error: [] });
		}

		if (!response.ok) {
			const responseText = await response.text();
			const message = `Failed to remove dac_authorizations of application '${applicationId}' from study '${studyId}'`;
			logger.error('[AUTHZ]:', message, `Status: ${response.status}, Message: ${responseText}`);
			return failure('SYSTEM_ERROR', message);
		}

		const res = await response.json();

		const resultRemoveDacAuthorizations = authZRemoveDacAuthorizationsResponse.safeParse(res);
		if (!resultRemoveDacAuthorizations.success) {
			const message = `AuthZ service returned unexpected response when removing dac_authorizations from study ${studyId}`;
			logger.error(`[AUTHZ]: ${message}`, JSON.stringify(res));
			return failure('SYSTEM_ERROR', message);
		}

		return success(resultRemoveDacAuthorizations.data);
	} catch (error) {
		const message = `Unexpected error while removing dac_authorizations of application ${applicationId} from study ${studyId}`;
		logger.error('[AUTHZ]:', message, error);
		return failure('SYSTEM_ERROR', message);
	}
};

/**
 * @param group
 * @returns returns a list of emails associated with the given group
 */
export const getGroupEmails = async (
	group: string,
): AsyncResult<string[], 'SYSTEM_ERROR' | 'FORBIDDEN' | 'NOT_FOUND'> => {
	try {
		const response = await fetchAuthZResource(`/group/${group}`);

		if (response.status === 204) {
			// A "204 No content" response is returned when the user is not registered.
			return failure('NOT_FOUND', 'Unable to retrieve user information from the PCGL AuthZ service.');
		}

		const res = await response.json();

		const resultGroup = authzGroupResponseValidation.safeParse(res);

		if (!resultGroup.success) {
			const message = `AuthZ service returned unexpected when look for groups`;
			logger.error(`[AUTHZ]: ${message}`, JSON.stringify(res));
			return failure('SYSTEM_ERROR', message);
		}

		const emails = resultGroup.data.flatMap((member) => member.emails.map((e) => e.address.toLowerCase()));

		// new Set(emails) sanitizies the emails for duplicates
		return success([...new Set(emails)]);
	} catch (error) {
		logger.error(`[AUTHZ]: Unexpected error while fetching group membership from the Authz service`, error);
		return failure('SYSTEM_ERROR', `Error contacting the PCGL Authorization Service.`);
	}
};

/*
 * Function to reload the AuthZ service
 * Reloading the AuthZ service will refresh the users information and permissions in the AuthZ service.
 */
export const reloadAuthZService = async (): AsyncResult<null, 'SYSTEM_ERROR'> => {
	try {
		const response = await fetchAuthZResource('/reload', '', {
			method: 'POST',
		});

		if (!response.ok) {
			const responseText = await response.text();
			const message = `Failed to reload AuthZ service`;
			logger.error('[AUTHZ]:', message, `Status: ${response.status}, Message: ${responseText}`);
			return failure('SYSTEM_ERROR', message);
		}

		return success(null);
	} catch (error) {
		const message = `Unexpected error while reloading AuthZ service`;
		logger.error('[AUTHZ]:', message, error);
		return failure('SYSTEM_ERROR', message);
	}
};
