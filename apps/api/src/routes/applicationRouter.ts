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

import express, { type Request } from 'express';

import {
	ApplicationStates,
	type ApplicationDTO,
	type ApplicationHistoryResponseData,
	type ApplicationListResponse,
	type ApplicationResponseData,
	type DacCommentRecord,
	type RevisionsDTO,
} from '@pcgl-daco/data-model';
import { withBodySchemaValidation, withParamsSchemaValidation } from '@pcgl-daco/request-utils';
import {
	applicationRevisionRequestSchema,
	basicApplicationParamSchema,
	dacCommentsGetParamSchema,
	editApplicationRequestSchema,
	isPositiveInteger,
	rejectApplicationRequestSchema,
	revokeApplicationRequestSchema,
	submitDacCommentsSchema,
} from '@pcgl-daco/validation';

import {
	approveApplication,
	closeApplication,
	createApplication,
	createApplicationPDF,
	dacRejectApplication,
	editApplication,
	getAllApplications,
	getApplicationById,
	getApplicationHistory,
	getDacComments,
	getRevisions,
	requestApplicationRevisionsByDac,
	requestApplicationRevisionsByInstitutionalRep,
	revokeApplication,
	submitApplication,
	submitDacComment,
	submitRevision,
	withdrawApplication,
} from '@/controllers/applicationController.js';
import BaseLogger from '@/logger.js';
import { accessMiddleware } from '@/middleware/accessMiddleware.ts';
import { isAssociatedRep, isUserDacChair, isUserDacMember } from '@/service/authService.ts';
import { TrademarkEnum } from '@/service/pdf/pdfService.ts';
import { authErrorResponseHandler, authFailure, getAuthorizedDacIds, getUserName } from '@/service/utils.ts';
import { convertToBasicApplicationRecord } from '@/utils/aliases.ts';
import { failure } from '@/utils/results.js';
import { apiZodErrorMapping } from '@/utils/validation.js';
import type { ResponseWithData } from './types.ts';

const applicationRouter = express.Router();
const logger = BaseLogger.forModule('applicationRouter');

applicationRouter.post(
	'/create',
	async (request: Request, response: ResponseWithData<ApplicationDTO, ['UNAUTHORIZED', 'SYSTEM_ERROR']>) => {
		const { user } = request.session;

		if (user) {
			const { userId, emails } = user;
			const applicantPrimaryEmail = emails.find((record) => record.type === 'official')?.address || emails[0]?.address;

			if (!applicantPrimaryEmail) {
				authErrorResponseHandler(
					response,
					failure('NOT_FOUND', 'No primary email address provided, cannot create Application.'),
				);
				return;
			}

			const result = await createApplication({ user_id: userId, applicant_institutional_email: applicantPrimaryEmail });

			if (result.success) {
				response.status(201).json(result.data);
			} else {
				response.status(500).json({ error: 'SYSTEM_ERROR', message: result.message });
			}
		} else {
			authErrorResponseHandler(response, authFailure);
			return;
		}
	},
);

applicationRouter.post(
	'/:applicationId/edit',
	accessMiddleware({ accessConfig: { applicant: true } }),
	withParamsSchemaValidation(
		basicApplicationParamSchema,
		apiZodErrorMapping,
		withBodySchemaValidation(
			editApplicationRequestSchema,
			apiZodErrorMapping,
			async (
				request: Request,
				response: ResponseWithData<
					ApplicationResponseData,
					['NOT_FOUND', 'UNAUTHORIZED', 'FORBIDDEN', 'SYSTEM_ERROR', 'INVALID_REQUEST']
				>,
			) => {
				const { user } = request.session;
				const applicationId = Number(request.params.applicationId);

				if (user) {
					const data = request.body;
					const { update } = data;
					try {
						const result = await editApplication({ id: applicationId, update });
						if (result.success) {
							response.status(200).json(result.data);
							return;
						}
						switch (result.error) {
							case 'SYSTEM_ERROR': {
								response.status(500).json({ error: result.error, message: result.message });
								return;
							}
							case 'INVALID_STATE_TRANSITION': {
								response.status(400).json({ error: 'INVALID_REQUEST', message: result.message });
								return;
							}
							case 'NOT_FOUND': {
								response.status(404).json({ error: result.error, message: result.message });
								return;
							}
							default: {
								response.status(500).json({ error: 'SYSTEM_ERROR', message: result.message });
								return;
							}
						}
					} catch (error) {
						response.status(500).json({ error: 'SYSTEM_ERROR', message: 'Unexpected error.' });
						return;
					}
				} else {
					authErrorResponseHandler(response, authFailure);
					return;
				}
			},
		),
	),
);

/**
 * TODO: validate queryParam options using zod
 */
applicationRouter.get(
	'/',
	async (
		request: Request,
		response: ResponseWithData<ApplicationListResponse, ['INVALID_REQUEST', 'UNAUTHORIZED', 'SYSTEM_ERROR']>,
	) => {
		const { user } = request.session;
		if (!user) {
			authErrorResponseHandler(response, authFailure);
			return;
		}

		const { userId, isPcglDac } = user;

		const {
			state: stateQuery,
			sort: sortQuery,
			page,
			pageSize,
			isApplicantView: isApplicantViewQuery,
			search,
		} = request.query;

		const pageRequested = page ? Number(page) : undefined;
		const pageSizeRequested = pageSize ? Number(pageSize) : undefined;
		const searchResult = search ? String(search) : undefined;

		/**
		 * We need to ensure that the page size or page somehow passed into here is not negative or not a number.
		 * If it is, we need to throw a client error, warning them that that's a bad request.
		 */
		if (
			(pageRequested !== undefined && pageRequested !== 0 && !isPositiveInteger(pageRequested)) ||
			(pageSizeRequested !== undefined && !isPositiveInteger(pageSizeRequested))
		) {
			response
				.status(400)
				.json({ error: 'INVALID_REQUEST', message: 'Page and/or page size must be a positive integer.' });
			return;
		}

		let sort = [];
		let state = [];
		let isApplicantView;

		try {
			sort = typeof sortQuery === 'string' ? JSON.parse(sortQuery) : [];
			state = typeof stateQuery === 'string' ? JSON.parse(stateQuery as any) : [];
			isApplicantView = typeof isApplicantViewQuery === 'string' ? isApplicantViewQuery === 'true' : undefined;
		} catch {
			response.status(400).json({
				error: 'INVALID_REQUEST',
				message: 'Invalid formatting - sort and/or state parameters contain invalid JSON.',
			});
			return;
		}

		const authorizedDacIds = getAuthorizedDacIds(user);

		const result = await getAllApplications({
			userId,
			state,
			sort,
			page: pageRequested,
			pageSize: pageSizeRequested,
			search: searchResult,
			isApplicantView,
			isPcglDac,
			authorizedDacIds,
		});

		if (result.success) {
			response.status(200).json(result.data);
			return;
		} else {
			switch (result.error) {
				case 'SYSTEM_ERROR': {
					response.status(500).json({ error: result.error, message: result.message });
					return;
				}
				case 'INVALID_PARAMETERS': {
					response.status(400).json({ error: 'INVALID_REQUEST', message: result.message });
					return;
				}
				default: {
					response.status(500).json({ error: 'SYSTEM_ERROR', message: result.message });
					return;
				}
			}
		}
	},
);

applicationRouter.get(
	'/:applicationId',
	accessMiddleware(),
	withParamsSchemaValidation(
		basicApplicationParamSchema,
		apiZodErrorMapping,
		async (
			request: Request,
			response: ResponseWithData<
				ApplicationResponseData,
				['INVALID_REQUEST', 'UNAUTHORIZED', 'FORBIDDEN', 'SYSTEM_ERROR', 'NOT_FOUND']
			>,
		) => {
			const { user } = request.session;
			if (user) {
				const applicationId = Number(request.params.applicationId);
				const result = await getApplicationById({ applicationId });

				if (result.success) {
					const { data } = result;
					response.status(200).json(data);
					return;
				}

				switch (result.error) {
					case 'NOT_FOUND': {
						response.status(404).json({ error: 'NOT_FOUND', message: result.message });
						return;
					}
					case 'SYSTEM_ERROR':
					default: {
						response.status(500).json({ error: 'SYSTEM_ERROR', message: result.message });
						return;
					}
				}
			} else {
				authErrorResponseHandler(response, authFailure);
				return;
			}
		},
	),
);

applicationRouter.post(
	'/:applicationId/approve',
	accessMiddleware({ accessConfig: { dacChair: true } }),
	withParamsSchemaValidation(
		basicApplicationParamSchema,
		apiZodErrorMapping,
		async (
			request: Request,
			response: ResponseWithData<ApplicationDTO, ['NOT_FOUND', 'UNAUTHORIZED', 'INVALID_REQUEST', 'SYSTEM_ERROR']>,
		) => {
			const { user } = request.session;
			if (user) {
				try {
					const applicationId = Number(request.params.applicationId);
					const userName = getUserName(user);
					// AuthZ is called with the refresh token as Bearer, the same token used to load the user from AuthZ
					const approverAccessToken = request.session.account?.refreshToken;

					if (!approverAccessToken) {
						response.status(401).json({ error: 'UNAUTHORIZED', message: 'Approver refresh token is missing.' });
						return;
					}

					const approvalResult = await approveApplication({
						applicationId,
						approverAccessToken,
						userName,
					});

					if (approvalResult.success) {
						/**
						 * We want to auto generate a PDF on successful approval, as such call the local createApplicationPDF function.
						 */
						const pdfGenerate = await createApplicationPDF({ applicationId, trademark: TrademarkEnum.APPROVED });
						if (pdfGenerate.success) {
							response.status(200).json(approvalResult.data);
							return;
						}

						switch (pdfGenerate.error) {
							case 'NOT_FOUND': {
								logger.error(
									`Application ${approvalResult.data.id} was approved, however, PDF was unable to be generated because required data was not found.`,
								);

								response.status(404).json({
									error: 'NOT_FOUND',
									message:
										'Application was approved, but PDF was unable to be generated because required data was not found.',
								});
								return;
							}
							case 'SYSTEM_ERROR': {
								logger.error(
									`Application ${approvalResult.data.id} was approved, however, PDF was unable to be generated. ${pdfGenerate.message}`,
								);

								response.status(500).json({
									error: 'SYSTEM_ERROR',
									message: `Application was successfully approved, however, a PDF generation error occurred.`,
								});
								return;
							}
						}
					}

					switch (approvalResult.error) {
						case 'INVALID_STATE_TRANSITION': {
							response.status(400).json({ error: 'INVALID_REQUEST', message: approvalResult.message });
							return;
						}
						case 'SYSTEM_ERROR': {
							response.status(500).json({ error: approvalResult.error, message: approvalResult.message });
							return;
						}
						case 'NOT_FOUND': {
							response.status(404).json({ error: approvalResult.error, message: 'Application not found.' });
							return;
						}
						default: {
							response.status(500).json({ error: 'SYSTEM_ERROR', message: approvalResult.message });
							return;
						}
					}
				} catch (error) {
					response
						.status(500)
						.json({ error: 'SYSTEM_ERROR', message: `Something went wrong, please try again later.` });
				}
			} else {
				authErrorResponseHandler(response, authFailure);
				return;
			}
		},
	),
);

applicationRouter.post(
	'/:applicationId/reject',
	accessMiddleware({ accessConfig: { dacChair: true } }),
	withParamsSchemaValidation(
		basicApplicationParamSchema,
		apiZodErrorMapping,
		withBodySchemaValidation(
			rejectApplicationRequestSchema,
			apiZodErrorMapping,
			async (
				request: Request,
				response: ResponseWithData<ApplicationDTO, ['INVALID_REQUEST', 'NOT_FOUND', 'SYSTEM_ERROR', 'UNAUTHORIZED']>,
			) => {
				const { user } = request.session;
				if (user) {
					try {
						const { rejectionReason } = request.body;
						const applicationId = Number(request.params.applicationId);
						const userName = getUserName(user);
						const result = await dacRejectApplication({ applicationId, rejectionReason, userName });

						if (!result.success) {
							switch (result.error) {
								case 'INVALID_STATE_TRANSITION': {
									response.status(400).json({ error: 'INVALID_REQUEST', message: result.message });
									return;
								}
								case 'SYSTEM_ERROR': {
									response.status(500).json({ error: 'SYSTEM_ERROR', message: result.message });
									return;
								}
								case 'NOT_FOUND': {
									response.status(404).json({ error: 'NOT_FOUND', message: result.message });
									return;
								}
								default: {
									response.status(500).json({ error: 'SYSTEM_ERROR', message: result.message });
									return;
								}
							}
						}

						const pdfGenerate = await createApplicationPDF({ applicationId, trademark: TrademarkEnum.REJECTED });

						if (!pdfGenerate.success) {
							logger.error(`Application ${applicationId} failed to generate REJECTION Application PDF.`);
							return;
						}
						response.status(200).json(result.data);
						return;
					} catch (error) {
						response.status(500).json({ error: 'SYSTEM_ERROR', message: `Unexpected error.` });
					}
				} else {
					authErrorResponseHandler(response, authFailure);
					return;
				}
			},
		),
	),
);

applicationRouter.post(
	'/:applicationId/submit-revisions',
	accessMiddleware({ accessConfig: { applicant: true } }),
	withParamsSchemaValidation(
		basicApplicationParamSchema,
		apiZodErrorMapping,
		async (
			request: Request,
			response: ResponseWithData<
				ApplicationDTO,
				['NOT_FOUND', 'UNAUTHORIZED', 'FORBIDDEN', 'SYSTEM_ERROR', 'INVALID_REQUEST']
			>,
		) => {
			const { user } = request.session;
			if (!user) {
				authErrorResponseHandler(response, authFailure);
				return;
			}

			const applicationId = Number(request.params.applicationId);

			try {
				// We need to get the application to validate that this user submit revisions
				const applicationResult = await getApplicationById({ applicationId });

				if (!applicationResult.success) {
					response.status(404).json({ error: applicationResult.error, message: applicationResult.message });
					return;
				}

				const userName = getUserName(user);
				const result = await submitRevision({ applicationId, userName });

				if (!result.success) {
					switch (result.error) {
						case 'INVALID_STATE_TRANSITION': {
							response.status(400).json({ error: 'INVALID_REQUEST', message: result.message });
							return;
						}
						case 'NOT_FOUND': {
							response.status(404).json({ error: result.error, message: result.message });
							return;
						}
						case 'SYSTEM_ERROR': {
							response.status(500).json({ error: result.error, message: result.message });
							return;
						}
						default: {
							response.status(500).json({ error: 'SYSTEM_ERROR', message: result.message });
							return;
						}
					}
				}

				const aliasedResponse = convertToBasicApplicationRecord(result.data);

				if (!aliasedResponse.success) {
					response.status(500).json({ error: 'SYSTEM_ERROR', message: aliasedResponse.message });
					return;
				}

				response.status(200).json(aliasedResponse.data);
				return;
			} catch (error) {
				response.status(500).json({
					error: 'SYSTEM_ERROR',
					message: 'Sorry something went wrong, please try again later.',
				});
			}
		},
	),
);

applicationRouter.post(
	'/:applicationId/revoke',
	accessMiddleware({ accessConfig: { dacChair: true, applicant: true } }),
	withParamsSchemaValidation(
		basicApplicationParamSchema,
		apiZodErrorMapping,
		withBodySchemaValidation(
			revokeApplicationRequestSchema,
			apiZodErrorMapping,
			async (
				request: Request,
				response: ResponseWithData<
					ApplicationDTO,
					['NOT_FOUND', 'UNAUTHORIZED', 'FORBIDDEN', 'SYSTEM_ERROR', 'INVALID_REQUEST']
				>,
			) => {
				const { user } = request.session;
				const applicationId = Number(request.params.applicationId);

				if (!user) {
					authErrorResponseHandler(response, authFailure);
					return;
				}

				const applicationResult = await getApplicationById({ applicationId });

				if (!applicationResult.success) {
					switch (applicationResult.error) {
						case 'NOT_FOUND':
							response.status(404);
							break;
						case 'SYSTEM_ERROR':
							response.status(500);
							break;
						default:
							response.status(500);
					}
					return;
				}

				const { revokeReason } = request.body;
				const isChair = user.dacChair.some((dacId) => dacId === applicationResult.data.dacId);
				const userName = getUserName(user);
				// AuthZ is called with the refresh token as Bearer, the same token used to load the user from AuthZ
				const accessToken = request.session.account?.refreshToken;

				if (!accessToken) {
					response.status(401).json({ error: 'UNAUTHORIZED', message: 'Refresh token is missing.' });
					return;
				}
				const result = await revokeApplication(applicationId, isChair, revokeReason, userName, accessToken);

				if (!result.success) {
					switch (result.error) {
						case 'INVALID_STATE_TRANSITION': {
							response.status(400).json({ error: 'INVALID_REQUEST', message: result.message });
							return;
						}
						case 'NOT_FOUND': {
							response.status(404).json({ error: result.error, message: result.message });
							return;
						}
						case 'SYSTEM_ERROR': {
							response.status(500).json({ error: result.error, message: result.message });
							return;
						}
						default: {
							response.status(500).json({ error: 'SYSTEM_ERROR', message: result.message });
							return;
						}
					}
				}
				const pdfGenerate = await createApplicationPDF({ applicationId, trademark: TrademarkEnum.REVOKED });

				if (!pdfGenerate.success) {
					logger.error(`Application ${applicationId} failed to generate REVOKED Application PDF.`);
					response.status(500).json({ error: pdfGenerate.error, message: pdfGenerate.message });
					return;
				}
				response.status(200).json(result.data);
				return;
			},
		),
	),
);

applicationRouter.post(
	'/:applicationId/close',
	accessMiddleware({ accessConfig: { applicant: true, dacChair: true } }),
	withParamsSchemaValidation(
		basicApplicationParamSchema,
		apiZodErrorMapping,
		async (
			request: Request,
			response: ResponseWithData<ApplicationDTO, ['INVALID_REQUEST', 'UNAUTHORIZED', 'NOT_FOUND', 'SYSTEM_ERROR']>,
		) => {
			const { user } = request.session;
			if (user) {
				try {
					const applicationId = Number(request.params.applicationId);
					const userName = getUserName(user);
					const result = await closeApplication({ applicationId, userName });

					if (!result.success) {
						switch (result.error) {
							case 'INVALID_STATE_TRANSITION': {
								response.status(400).json({ error: 'INVALID_REQUEST', message: result.message });
								return;
							}
							case 'NOT_FOUND': {
								response.status(404).json({ error: result.error, message: result.message });
								return;
							}
							case 'SYSTEM_ERROR': {
								response.status(500).json({ error: result.error, message: result.message });
								return;
							}
							default: {
								response.status(500).json({ error: 'SYSTEM_ERROR', message: result.message });
								return;
							}
						}
					}

					const pdfGenerate = await createApplicationPDF({ applicationId, trademark: TrademarkEnum.CLOSED });

					if (!pdfGenerate.success) {
						logger.error(`Application ${applicationId} failed to generate CLOSED Application PDF.`);
					}

					response.status(200).json(result.data);
					return;
				} catch (error) {
					response.status(500).json({
						error: 'SYSTEM_ERROR',
						message: 'Unexpected error.',
					});
				}
			} else {
				authErrorResponseHandler(response, authFailure);
				return;
			}
		},
	),
);

applicationRouter.post(
	'/:applicationId/withdraw',
	accessMiddleware({ accessConfig: { applicant: true } }),
	withParamsSchemaValidation(
		basicApplicationParamSchema,
		apiZodErrorMapping,
		async (
			request: Request,
			response: ResponseWithData<
				ApplicationDTO,
				['INVALID_REQUEST', 'FORBIDDEN', 'UNAUTHORIZED', 'NOT_FOUND', 'SYSTEM_ERROR']
			>,
		) => {
			const { user } = request.session;
			if (user) {
				const applicationId = Number(request.params.applicationId);

				try {
					const application = await getApplicationById({ applicationId });

					if (!application.success) {
						switch (application.error) {
							case 'NOT_FOUND':
								response.status(404);
								break;
							case 'SYSTEM_ERROR':
								response.status(500);
								break;
							default:
								response.status(500);
						}

						response.send({
							error: application.error,
							message: application.message,
						});
						return;
					}

					const userName = getUserName(user);
					const result = await withdrawApplication({ applicationId, userName });

					if (result.success) {
						response.status(200).json(result.data);
						return;
					}

					switch (result.error) {
						case 'INVALID_STATE_TRANSITION':
							response.status(400);
							break;
						case 'NOT_FOUND':
							response.status(404);
							break;
						default:
							response.status(500);
					}

					response.send({
						error: result.error === 'INVALID_STATE_TRANSITION' ? 'INVALID_REQUEST' : result.error,
						message: result.message,
					});
				} catch (error) {
					response.status(500).json({
						error: 'SYSTEM_ERROR',
						message: 'Something went wrong, please try again later.',
					});
				}
			} else {
				authErrorResponseHandler(response, authFailure);
				return;
			}
		},
	),
);

applicationRouter.post(
	'/:applicationId/submit',
	accessMiddleware({ accessConfig: { applicant: true, institutionalRep: true } }),
	withParamsSchemaValidation(
		basicApplicationParamSchema,
		apiZodErrorMapping,
		async (
			request: Request,
			response: ResponseWithData<
				ApplicationDTO,
				['NOT_FOUND', 'UNAUTHORIZED', 'FORBIDDEN', 'SYSTEM_ERROR', 'INVALID_REQUEST']
			>,
		) => {
			const { user } = request.session;
			if (user) {
				try {
					const applicationId = Number(request.params.applicationId);
					const applicationResult = await getApplicationById({ applicationId });
					if (!applicationResult.success) {
						response.status(500).json({ error: applicationResult.error, message: applicationResult.message });
						return;
					}

					const isApplicationUser = applicationResult.data.userId === user.userId;
					const isRep = await isAssociatedRep(user, applicationId);

					// Only rep and applicant can submit an application
					if (isApplicationUser || isRep) {
						const userName = getUserName(user);
						const result = await submitApplication({ applicationId, userName });

						if (!result.success) {
							switch (result.error) {
								case 'INVALID_STATE_TRANSITION': {
									response.status(400).json({ error: 'INVALID_REQUEST', message: result.message });
									return;
								}
								case 'NOT_FOUND': {
									response.status(404).json({ error: result.error, message: result.message });
									return;
								}
								case 'SYSTEM_ERROR': {
									response.status(500).json({ error: result.error, message: result.message });
									return;
								}
								default: {
									response.status(500).json({ error: 'SYSTEM_ERROR', message: result.message });
									return;
								}
							}
						}
						const pdfGenerate = await createApplicationPDF({ applicationId, trademark: TrademarkEnum.NOT_APPROVED });

						if (!pdfGenerate.success) {
							logger.error(`Application ${applicationId} failed to generate NOT APPROVED Application PDF.`);
						}

						response.status(200).json(result.data);
						return;
					}

					response.status(403).json({ error: 'FORBIDDEN', message: 'Unexpected error.' });
					return;
				} catch (error) {
					response.status(500).json({
						error: 'SYSTEM_ERROR',
						message: 'Unexpected error.',
					});
				}
			} else {
				authErrorResponseHandler(response, authFailure);
				return;
			}
		},
	),

	/**
	 *
	 * POST endpoint to submit comments on a application
	 *
	 */ applicationRouter.post(
		'/:applicationId/dac-member/submit-comment',
		accessMiddleware({ accessConfig: { dacChair: true, dacMember: true } }),
		withParamsSchemaValidation(
			basicApplicationParamSchema,
			apiZodErrorMapping,
			withBodySchemaValidation(
				submitDacCommentsSchema,
				apiZodErrorMapping,
				async (
					request,
					response: ResponseWithData<
						DacCommentRecord,
						['UNAUTHORIZED', 'SYSTEM_ERROR', 'NOT_FOUND', 'INVALID_REQUEST']
					>,
				) => {
					const { user } = request.session;
					if (user) {
						try {
							const applicationId = Number(request.params.applicationId);
							const { message, section, toDacChair } = request.body;
							const { userId } = user;
							const userName = getUserName(user);

							const applicationResult = await getApplicationById({ applicationId });

							if (!applicationResult.success) {
								response.status(500).json({ error: applicationResult.error, message: applicationResult.message });
								return;
							}

							if (
								applicationResult.data.state === ApplicationStates.APPROVED ||
								applicationResult.data.state === ApplicationStates.REJECTED ||
								applicationResult.data.state === ApplicationStates.REVOKED ||
								applicationResult.data.state === ApplicationStates.CLOSED
							) {
								response.status(400).json({ error: 'INVALID_REQUEST', message: 'Application not open for comments.' });
								return;
							}

							const result = await submitDacComment({
								applicationId,
								userId,
								userName,
								message,
								section,
								toDacChair,
							});

							if (!result.success) {
								response.status(500).json({ error: result.error, message: result.message });
								return;
							}

							response.status(201).json(result.data);
							return;
						} catch (error) {
							response.status(500).json({
								error: 'SYSTEM_ERROR',
								message: 'Unexpected error.',
							});
						}
					} else {
						authErrorResponseHandler(response, authFailure);
						return;
					}
				},
			),
		),
	),

	// Endpoint for dac chair to request revisions
	applicationRouter.post(
		'/:applicationId/dac-chair/request-revisions',
		accessMiddleware({ accessConfig: { dacChair: true } }),
		withBodySchemaValidation(
			applicationRevisionRequestSchema,
			apiZodErrorMapping,
			async (
				request: Request,
				response: ResponseWithData<ApplicationDTO, ['INVALID_REQUEST', 'NOT_FOUND', 'SYSTEM_ERROR', 'UNAUTHORIZED']>,
			) => {
				const { user } = request.session;
				if (user) {
					try {
						const applicationId = Number(request.params.applicationId);

						if (!isPositiveInteger(applicationId)) {
							response.status(400).json({
								error: 'INVALID_REQUEST',
								message: 'Invalid request. ApplicationId is required and must be a valid number.',
							});
							return;
						}

						const revisions = request.body;
						const userName = getUserName(user);

						// Call service method to handle request
						const updatedApplication = await requestApplicationRevisionsByDac({
							applicationId,
							userName,
							revisionData: {
								application_id: applicationId,
								comments: revisions.comments,
								applicant_approved: revisions.applicantApproved,
								applicant_notes: revisions.applicantNotes,
								institution_rep_approved: revisions.institutionRepApproved,
								institution_rep_notes: revisions.institutionRepNotes,
								collaborators_approved: revisions.collaboratorsApproved,
								collaborators_notes: revisions.collaboratorsNotes,
								project_approved: revisions.projectApproved,
								project_notes: revisions.projectNotes,
								ethics_approved: revisions.ethicsApproved,
								ethics_notes: revisions.ethicsNotes,
								agreements_approved: revisions.agreementsApproved,
								agreements_notes: revisions.agreementsNotes,
								appendices_approved: revisions.appendicesApproved,
								appendices_notes: revisions.appendicesNotes,
								sign_and_submit_approved: revisions.signAndSubmitApproved,
								sign_and_submit_notes: revisions.signAndSubmitNotes,
							},
						});

						if (updatedApplication.success) {
							response.status(200).json(updatedApplication.data);
							return;
						}

						switch (updatedApplication.error) {
							case 'INVALID_STATE_TRANSITION': {
								response.status(400).json({ error: 'INVALID_REQUEST', message: updatedApplication.message });
								return;
							}
							case 'NOT_FOUND': {
								response.status(404).json({ error: updatedApplication.error, message: updatedApplication.message });
								return;
							}
							case 'SYSTEM_ERROR': {
								response.status(500).json({ error: updatedApplication.error, message: updatedApplication.message });
								return;
							}
							default: {
								response.status(500).json({ error: 'SYSTEM_ERROR', message: updatedApplication.message });
								return;
							}
						}
					} catch (error) {
						response.status(500).json({
							error: 'SYSTEM_ERROR',
							message: 'Unexpected error.',
						});
					}
				} else {
					authErrorResponseHandler(response, authFailure);
					return;
				}
			},
		),
	),
);

// Endpoint for reps to request revisions
applicationRouter.post(
	'/:applicationId/rep/request-revisions',
	accessMiddleware({ accessConfig: { institutionalRep: true } }),
	withParamsSchemaValidation(
		basicApplicationParamSchema,
		apiZodErrorMapping,
		withBodySchemaValidation(
			applicationRevisionRequestSchema,
			apiZodErrorMapping,
			async (
				request: Request,
				response: ResponseWithData<
					ApplicationDTO,
					['NOT_FOUND', 'SYSTEM_ERROR', 'INVALID_REQUEST', 'UNAUTHORIZED', 'INVALID_STATE_TRANSITION', 'FORBIDDEN']
				>,
			) => {
				const { user } = request.session;
				if (user) {
					try {
						const applicationId = Number(request.params.applicationId);
						const revisionData = request.body;

						const userName = getUserName(user);

						// Call service method to handle request
						const updatedApplication = await requestApplicationRevisionsByInstitutionalRep({
							applicationId,
							userName,
							revisionData: {
								application_id: applicationId,
								comments: revisionData.comments,
								applicant_approved: revisionData.applicantApproved,
								applicant_notes: revisionData.applicantNotes,
								institution_rep_approved: revisionData.institutionRepApproved,
								institution_rep_notes: revisionData.institutionRepNotes,
								collaborators_approved: revisionData.collaboratorsApproved,
								collaborators_notes: revisionData.collaboratorsNotes,
								project_approved: revisionData.projectApproved,
								project_notes: revisionData.projectNotes,
								ethics_approved: revisionData.ethicsApproved,
								ethics_notes: revisionData.ethicsNotes,
								agreements_approved: revisionData.agreementsApproved,
								agreements_notes: revisionData.agreementsNotes,
								appendices_approved: revisionData.appendicesApproved,
								appendices_notes: revisionData.appendicesNotes,
								sign_and_submit_approved: revisionData.signAndSubmitApproved,
								sign_and_submit_notes: revisionData.signAndSubmitNotes,
							},
						});
						if (updatedApplication.success) {
							response.status(200).json(updatedApplication.data);
							return;
						}
						switch (updatedApplication.error) {
							case 'INVALID_STATE_TRANSITION': {
								response.status(400).json({ error: 'INVALID_REQUEST', message: updatedApplication.message });
								return;
							}
							case 'NOT_FOUND': {
								response.status(404).json({ error: updatedApplication.error, message: updatedApplication.message });
								return;
							}
							case 'SYSTEM_ERROR': {
								response.status(500).json({ error: updatedApplication.error, message: updatedApplication.message });
								return;
							}
							default: {
								response.status(500).json({ error: 'SYSTEM_ERROR', message: updatedApplication.message });
								return;
							}
						}
					} catch (error) {
						response.status(500).json({
							error: 'SYSTEM_ERROR',
							message: 'Unexpected error.',
						});
					}
				} else {
					authErrorResponseHandler(response, authFailure);
					return;
				}
			},
		),
	),
);

/**
 *
 * GET endpoint to retrieve comments on a application
 *
 */
applicationRouter.get(
	'/:applicationId/dac/comments/:section',
	accessMiddleware({ accessConfig: { dacChair: true, dacMember: true } }),
	withParamsSchemaValidation(
		dacCommentsGetParamSchema,
		apiZodErrorMapping,
		async (
			request,
			response: ResponseWithData<
				DacCommentRecord[],
				['UNAUTHORIZED', 'NOT_FOUND', 'FORBIDDEN', 'INVALID_REQUEST', 'SYSTEM_ERROR']
			>,
		) => {
			const { user } = request.session;
			if (user) {
				const { applicationId: paramsId, section } = request.params;
				const applicationId = Number(paramsId);
				try {
					if (!section) {
						response.status(400).json({ error: 'INVALID_REQUEST', message: 'Invalid params, section not found.' });
						return;
					}

					//  Need to check if user belongs to this application to retrieve comments
					const applicationResult = await getApplicationById({ applicationId });

					if (!applicationResult.success) {
						response.status(404).json({ error: applicationResult.error, message: applicationResult.message });
						return;
					}

					const isDacMember = isUserDacMember(user, applicationResult.data.dacId);
					const isDacChair = isUserDacChair(user, applicationResult.data.dacId);

					const isDacRole = isDacMember || isDacChair;

					const result = await getDacComments({
						applicationId: Number(applicationId),
						section,
						isDac: isDacRole,
					});

					if (!result.success) {
						response.status(500).json({ error: result.error, message: result.message });
						return;
					}

					// Return all comments if user is DAC chair
					if (isDacChair) {
						response.status(201).json(result.data);
						return;
					}

					//  Return dacChairOnly comments if user made the comment
					const filteredComments = result.data.filter((comment) => {
						if (comment.dacChairOnly && comment.userId !== user.userId) {
							return false;
						}
						return true;
					});

					response.status(201).json(filteredComments);
					return;
				} catch (error) {
					response.status(500).json({
						error: 'SYSTEM_ERROR',
						message: "We're sorry, an unexpected error occurred. Please try again later.",
					});
					return;
				}
			} else {
				authErrorResponseHandler(response, authFailure);
				return;
			}
		},
	),
);

applicationRouter.get(
	'/:applicationId/revisions',
	accessMiddleware({ accessConfig: { dacChair: true, dacMember: true, applicant: true, institutionalRep: true } }),
	withParamsSchemaValidation(
		basicApplicationParamSchema,
		apiZodErrorMapping,
		async (
			request: Request,
			response: ResponseWithData<RevisionsDTO[], ['FORBIDDEN', 'INVALID_REQUEST', 'NOT_FOUND', 'SYSTEM_ERROR']>,
		) => {
			const { applicationId } = request.params;

			try {
				const result = await getRevisions({ applicationId: Number(applicationId) });

				//Service only returns this if a SYSTEM_ERROR occurs, set to HTTP code 500 and bail if this is the case.
				if (!result.success) {
					response.status(500).json({ error: result.error, message: result.message });
					return;
				}

				response.status(200).json(result.data);
				return;
			} catch (error) {
				response.status(500).json({
					error: 'SYSTEM_ERROR',
					message: "We're sorry, an unexpected error occurred. Please try again later.",
				});
				return;
			}
		},
	),
);

applicationRouter.get(
	'/:applicationId/history',
	accessMiddleware(),
	withParamsSchemaValidation(
		basicApplicationParamSchema,
		apiZodErrorMapping,
		async (
			request: Request,
			response: ResponseWithData<
				ApplicationHistoryResponseData,
				['FORBIDDEN', 'INVALID_REQUEST', 'SYSTEM_ERROR', 'NOT_FOUND']
			>,
		) => {
			const { user } = request.session;
			if (user) {
				const applicationId = Number(request.params.applicationId);

				try {
					const result = await getApplicationHistory({ applicationId });

					if (!result.success) {
						response.status(500);
						response.send({
							error: result.error,
							message: result.message,
						});
						return;
					}

					response.status(200).json(result.data);
					return;
				} catch (error) {
					response.status(500).json({
						error: 'SYSTEM_ERROR',
						message: "We're sorry, an unexpected error occurred. Please try again later.",
					});
					return;
				}
			} else {
				authErrorResponseHandler(response, authFailure);
				return;
			}
		},
	),
);

export default applicationRouter;
