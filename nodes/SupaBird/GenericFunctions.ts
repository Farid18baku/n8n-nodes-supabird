import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	INodePropertyOptions,
	IPollFunctions,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';

export const SUPABIRD_BASE_URL = 'https://api.supabird.io/v1';

type SupaBirdContext = IExecuteFunctions | ILoadOptionsFunctions | IPollFunctions;

export interface SupaBirdResponse {
	statusCode: number;
	body: IDataObject;
}

const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_RETRY_WAIT_SECONDS = 30;

function headerValue(headers: IDataObject | undefined, name: string): string | undefined {
	if (!headers) return undefined;
	const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
	const value = key ? headers[key] : undefined;
	return value === undefined || value === null ? undefined : String(value);
}

/**
 * Sends an authenticated request to the SupaBird API and returns status code and body.
 * Error statuses are turned into NodeApiError with the API's own `message`
 * (the API key is never part of the error). 429 responses are retried a couple of
 * times, honouring Retry-After.
 */
export async function supaBirdApiRequestFull(
	this: SupaBirdContext,
	method: IHttpRequestMethods,
	path: string,
	body: IDataObject = {},
	qs: IDataObject = {},
	itemIndex?: number,
): Promise<SupaBirdResponse> {
	const options: IHttpRequestOptions = {
		method,
		url: `${SUPABIRD_BASE_URL}${path}`,
		qs,
		json: true,
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
	};
	if (Object.keys(body).length > 0) {
		options.body = body;
	}

	for (let attempt = 0; ; attempt++) {
		const response = (await this.helpers.httpRequestWithAuthentication.call(
			this,
			'supaBirdApi',
			options,
		)) as { statusCode: number; headers?: IDataObject; body?: unknown };

		const statusCode = response.statusCode;
		const responseBody = (
			response.body && typeof response.body === 'object' ? response.body : {}
		) as IDataObject;

		if (statusCode < 400) {
			return { statusCode, body: responseBody };
		}

		if (statusCode === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
			const retryAfter = Number(headerValue(response.headers, 'retry-after'));
			const waitSeconds = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 5;
			if (waitSeconds <= MAX_RETRY_WAIT_SECONDS) {
				await sleep(waitSeconds * 1000);
				continue;
			}
		}

		const apiMessage =
			typeof responseBody.message === 'string' ? responseBody.message : `HTTP ${statusCode}`;
		let message = apiMessage;
		let description: string | undefined;
		if (statusCode === 401) {
			message = 'The SupaBird API key is not valid';
			description = apiMessage;
		} else if (statusCode === 402) {
			message = 'SupaBird Pro or trial plan needed';
			description = apiMessage;
		} else if (statusCode === 429) {
			const retryAfter = headerValue(response.headers, 'retry-after');
			message = 'SupaBird rate limit reached';
			description = `${apiMessage}${retryAfter ? ` Retry after ${retryAfter} seconds.` : ''}`;
		}

		throw new NodeApiError(this.getNode(), responseBody as JsonObject, {
			message,
			description,
			httpCode: String(statusCode),
			itemIndex,
		});
	}
}

export async function supaBirdApiRequest(
	this: SupaBirdContext,
	method: IHttpRequestMethods,
	path: string,
	body: IDataObject = {},
	qs: IDataObject = {},
	itemIndex?: number,
): Promise<IDataObject> {
	const { body: responseBody } = await supaBirdApiRequestFull.call(
		this,
		method,
		path,
		body,
		qs,
		itemIndex,
	);
	return responseBody;
}

/**
 * Waits for a background job (`202 {job_id}`) to finish by polling GET /jobs/{id}.
 */
export async function pollSupaBirdJob(
	this: IExecuteFunctions,
	jobId: string,
	maxSeconds: number,
	itemIndex: number,
	intervalSeconds = 3,
): Promise<IDataObject> {
	const deadline = Date.now() + maxSeconds * 1000;
	do {
		await sleep(intervalSeconds * 1000);
		const job = await supaBirdApiRequest.call(
			this,
			'GET',
			`/jobs/${encodeURIComponent(jobId)}`,
			{},
			{},
			itemIndex,
		);
		if (job.status === 'completed') return job;
		if (job.status === 'failed') {
			throw new NodeOperationError(
				this.getNode(),
				typeof job.error === 'string' && job.error ? job.error : 'The SupaBird job failed',
				{ itemIndex, description: `Job ${jobId} failed` },
			);
		}
	} while (Date.now() < deadline);

	throw new NodeOperationError(
		this.getNode(),
		`The SupaBird job did not finish within ${maxSeconds} seconds`,
		{
			itemIndex,
			description: `Job ${jobId} is still running. Jobs are kept for 1 hour; look it up with GET /v1/jobs/${jobId}.`,
		},
	);
}

interface SocialSetSummary {
	id: string;
	name: string;
	is_default?: boolean;
	x_username?: string | null;
	can_post?: boolean;
}

/** Social set dropdown: label = name, value = id. */
export async function loadSocialSetOptions(
	this: ILoadOptionsFunctions,
): Promise<INodePropertyOptions[]> {
	const response = await supaBirdApiRequest.call(this, 'GET', '/social-sets');
	const sets = (response.data ?? []) as unknown as SocialSetSummary[];
	return sets.map((set) => ({
		name: set.name,
		value: set.id,
		description: set.x_username ? `X: @${set.x_username}` : undefined,
	}));
}
