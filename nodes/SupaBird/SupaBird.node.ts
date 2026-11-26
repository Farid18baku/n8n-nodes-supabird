import type {
	IDataObject,
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodePropertyOptions,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import {
	loadSocialSetOptions,
	pollSupaBirdJob,
	supaBirdApiRequest,
	supaBirdApiRequestFull,
} from './GenericFunctions';

const POST_JOB_TIMEOUT_SECONDS = 60;
const IDEAS_JOB_TIMEOUT_SECONDS = 120;

function splitList(value: string): string[] {
	return value
		.split(',')
		.map((entry) => entry.trim())
		.filter((entry) => entry !== '');
}

export class SupaBird implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'SupaBird',
		name: 'supaBird',
		icon: { light: 'file:supabird.svg', dark: 'file:supabird.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Social media growth agent: generate ideas, write and schedule posts across X, LinkedIn, Threads, Bluesky, Instagram and TikTok',
		defaults: {
			name: 'SupaBird',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'supaBirdApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Idea', value: 'idea' },
					{ name: 'Post', value: 'post' },
					{ name: 'Posting Slot', value: 'postingSlot' },
					{ name: 'Social Set', value: 'socialSet' },
				],
				default: 'post',
			},

			// ----------------------------------------------------------------
			// Post
			// ----------------------------------------------------------------
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['post'] } },
				options: [
					{
						name: 'Create',
						value: 'create',
						description: 'Schedule a post or thread',
						action: 'Create a post',
					},
					{
						name: 'Get',
						value: 'get',
						description: 'Get a post with its public URLs',
						action: 'Get a post',
					},
					{
						name: 'Unschedule',
						value: 'unschedule',
						description: 'Cancel a scheduled post (it moves to Drafts)',
						action: 'Unschedule a post',
					},
				],
				default: 'create',
			},
			{
				displayName: 'Post ID',
				name: 'postId',
				type: 'string',
				required: true,
				default: '',
				displayOptions: { show: { resource: ['post'], operation: ['get', 'unschedule'] } },
				description: 'ID of the post',
			},
			{
				displayName: 'Content Type',
				name: 'contentType',
				type: 'options',
				default: 'post',
				displayOptions: { show: { resource: ['post'], operation: ['create'] } },
				options: [
					{ name: 'Single Post', value: 'post' },
					{ name: 'Thread', value: 'thread' },
				],
			},
			{
				displayName: 'Text',
				name: 'text',
				type: 'string',
				typeOptions: { rows: 4 },
				required: true,
				default: '',
				displayOptions: {
					show: { resource: ['post'], operation: ['create'], contentType: ['post'] },
				},
				description: 'Text of the post',
			},
			{
				displayName: 'Thread Parts',
				name: 'threadParts',
				type: 'fixedCollection',
				typeOptions: { multipleValues: true },
				placeholder: 'Add Part',
				default: { parts: [{ text: '' }, { text: '' }] },
				displayOptions: {
					show: { resource: ['post'], operation: ['create'], contentType: ['thread'] },
				},
				description: 'The posts of the thread, in order (2 to 25)',
				options: [
					{
						displayName: 'Parts',
						name: 'parts',
						values: [
							{
								displayName: 'Text',
								name: 'text',
								type: 'string',
								typeOptions: { rows: 3 },
								default: '',
							},
						],
					},
				],
			},
			{
				displayName: 'When',
				name: 'when',
				type: 'options',
				default: 'nextSlot',
				displayOptions: { show: { resource: ['post'], operation: ['create'] } },
				options: [
					{
						name: 'At a Specific Time',
						value: 'scheduledAt',
						description: 'Schedule for a date and time in the future',
					},
					{
						name: 'Next Free Slot',
						value: 'nextSlot',
						description: 'Use the next free posting slot within 8 days',
					},
					{
						name: 'Now',
						value: 'now',
						description: 'Publish within about a minute',
					},
				],
			},
			{
				displayName: 'Scheduled At',
				name: 'scheduledAt',
				type: 'dateTime',
				required: true,
				default: '',
				displayOptions: {
					show: { resource: ['post'], operation: ['create'], when: ['scheduledAt'] },
				},
				description:
					'When to publish. Must be in the future. Use a value with a UTC offset (for example 2026-12-01T10:00:00+01:00) to be exact; without an offset the n8n server time zone is used.',
			},
			{
				displayName: 'Networks',
				name: 'networks',
				type: 'multiOptions',
				default: [],
				displayOptions: { show: { resource: ['post'], operation: ['create'] } },
				description:
					'Where to publish. If none are selected, the post goes to X only. Instagram and TikTok need media.',
				options: [
					{ name: 'All Connected', value: 'all' },
					{ name: 'Bluesky', value: 'bluesky' },
					{ name: 'Instagram', value: 'instagram' },
					{ name: 'LinkedIn', value: 'linkedin' },
					{ name: 'Threads', value: 'threads' },
					{ name: 'TikTok', value: 'tiktok' },
					{ name: 'X', value: 'x' },
				],
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: { show: { resource: ['post'], operation: ['create'] } },
				options: [
					{
						displayName: 'Bluesky Text',
						name: 'blueskyText',
						type: 'string',
						typeOptions: { rows: 3 },
						default: '',
						description: 'Alternative text for Bluesky',
					},
					{
						displayName: 'Instagram Text',
						name: 'instagramText',
						type: 'string',
						typeOptions: { rows: 3 },
						default: '',
						description: 'Alternative text for Instagram (up to 2200 characters)',
					},
					{
						displayName: 'LinkedIn Text',
						name: 'linkedinText',
						type: 'string',
						typeOptions: { rows: 3 },
						default: '',
						description: 'Alternative text for LinkedIn (up to 3000 characters)',
					},
					{
						displayName: 'Media URLs',
						name: 'mediaUrls',
						type: 'string',
						default: '',
						placeholder: 'https://example.com/a.jpg, https://example.com/b.jpg',
						description: 'Comma-separated public image URLs (up to 4)',
					},
					{
						displayName: 'Social Set Name or ID',
						name: 'socialSet',
						type: 'options',
						typeOptions: { loadOptionsMethod: 'getSocialSets' },
						default: '',
						description:
							'The social set (brand) to post as. Required when the account has several sets. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
					},
					{
						displayName: 'Threads Text',
						name: 'threadsText',
						type: 'string',
						typeOptions: { rows: 3 },
						default: '',
						description: 'Alternative text for Threads (up to 500 characters)',
					},
					{
						displayName: 'TikTok Text',
						name: 'tiktokText',
						type: 'string',
						typeOptions: { rows: 3 },
						default: '',
						description: 'Alternative text for TikTok (up to 2200 characters)',
					},
				],
			},

			// ----------------------------------------------------------------
			// Idea
			// ----------------------------------------------------------------
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['idea'] } },
				options: [
					{
						name: 'Generate',
						value: 'generate',
						description: 'Generate post ideas (runs as a background job, can take a minute or two)',
						action: 'Generate post ideas',
					},
				],
				default: 'generate',
			},
			{
				displayName: 'Writing Style',
				name: 'writingStyle',
				type: 'options',
				default: 'myStyle',
				displayOptions: { show: { resource: ['idea'], operation: ['generate'] } },
				options: [
					{ name: 'Creators', value: 'creators', description: 'Write like the given X creators' },
					{ name: 'My Style', value: 'myStyle', description: 'Write in your own voice' },
				],
			},
			{
				displayName: 'Creators',
				name: 'creators',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'creator_one, creator_two',
				displayOptions: {
					show: { resource: ['idea'], operation: ['generate'], writingStyle: ['creators'] },
				},
				description: 'Comma-separated X usernames (up to 10)',
			},
			{
				displayName: 'Number of Ideas',
				name: 'numberOfPosts',
				type: 'number',
				typeOptions: { minValue: 5, maxValue: 20 },
				default: 10,
				displayOptions: { show: { resource: ['idea'], operation: ['generate'] } },
				description: 'How many ideas to generate (5 to 20)',
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: { show: { resource: ['idea'], operation: ['generate'] } },
				options: [
					{
						displayName: 'Instructions',
						name: 'instructions',
						type: 'string',
						typeOptions: { rows: 3 },
						default: '',
						description: 'Extra guidance for the ideas, for example a topic or tone',
					},
					{
						displayName: 'Social Set Name or ID',
						name: 'socialSet',
						type: 'options',
						typeOptions: { loadOptionsMethod: 'getSocialSets' },
						default: '',
						description:
							'The social set (brand) to generate ideas for. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
					},
				],
			},

			// ----------------------------------------------------------------
			// Posting Slot
			// ----------------------------------------------------------------
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['postingSlot'] } },
				options: [
					{
						name: 'Add',
						value: 'add',
						description: 'Add a weekly posting slot',
						action: 'Add a posting slot',
					},
				],
				default: 'add',
			},
			{
				displayName: 'Weekday',
				name: 'weekday',
				type: 'options',
				required: true,
				default: 'monday',
				displayOptions: { show: { resource: ['postingSlot'], operation: ['add'] } },
				options: [
					{ name: 'Friday', value: 'friday' },
					{ name: 'Monday', value: 'monday' },
					{ name: 'Saturday', value: 'saturday' },
					{ name: 'Sunday', value: 'sunday' },
					{ name: 'Thursday', value: 'thursday' },
					{ name: 'Today', value: 'today' },
					{ name: 'Tomorrow', value: 'tomorrow' },
					{ name: 'Tuesday', value: 'tuesday' },
					{ name: 'Wednesday', value: 'wednesday' },
				],
			},
			{
				displayName: 'Local Time',
				name: 'localTime',
				type: 'string',
				required: true,
				default: '09:00',
				placeholder: '09:30',
				displayOptions: { show: { resource: ['postingSlot'], operation: ['add'] } },
				description: 'Time of day in 24-hour HH:MM, in your SupaBird time zone',
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: { show: { resource: ['postingSlot'], operation: ['add'] } },
				options: [
					{
						displayName: 'Social Set Name or ID',
						name: 'socialSet',
						type: 'options',
						typeOptions: { loadOptionsMethod: 'getSocialSets' },
						default: '',
						description:
							'The social set (brand) the slot belongs to. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
					},
					{
						displayName: 'Tag Name',
						name: 'tagName',
						type: 'string',
						default: '',
						description: 'Label for the slot, for example "launch"',
					},
				],
			},

			// ----------------------------------------------------------------
			// Social Set
			// ----------------------------------------------------------------
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['socialSet'] } },
				options: [
					{
						name: 'Get Many',
						value: 'getAll',
						description: 'Get many social sets with their connected accounts',
						action: 'Get many social sets',
					},
				],
				default: 'getAll',
			},
		],
	};

	methods = {
		loadOptions: {
			async getSocialSets(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				return await loadSocialSetOptions.call(this);
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;

				let output: IDataObject | IDataObject[] = {};

				if (resource === 'post' && operation === 'create') {
					output = await createPost.call(this, i);
				} else if (resource === 'post' && operation === 'get') {
					const postId = this.getNodeParameter('postId', i) as string;
					output = await supaBirdApiRequest.call(
						this,
						'GET',
						`/posts/${encodeURIComponent(postId)}`,
						{},
						{},
						i,
					);
				} else if (resource === 'post' && operation === 'unschedule') {
					const postId = this.getNodeParameter('postId', i) as string;
					output = await supaBirdApiRequest.call(
						this,
						'DELETE',
						`/posts/${encodeURIComponent(postId)}`,
						{},
						{},
						i,
					);
				} else if (resource === 'idea' && operation === 'generate') {
					output = await generateIdeas.call(this, i);
				} else if (resource === 'postingSlot' && operation === 'add') {
					output = await addPostingSlot.call(this, i);
				} else if (resource === 'socialSet' && operation === 'getAll') {
					const response = await supaBirdApiRequest.call(this, 'GET', '/social-sets', {}, {}, i);
					output = (response.data ?? []) as IDataObject[];
				} else {
					throw new NodeOperationError(
						this.getNode(),
						`The operation "${operation}" is not supported for resource "${resource}"`,
						{ itemIndex: i },
					);
				}

				returnData.push(
					...this.helpers.constructExecutionMetaData(this.helpers.returnJsonArray(output), {
						itemData: { item: i },
					}),
				);
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({
						json: { error: (error as Error).message },
						pairedItem: { item: i },
					});
					continue;
				}
				if (error instanceof NodeApiError) {
					throw new NodeApiError(this.getNode(), error as unknown as JsonObject, { itemIndex: i });
				}
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
			}
		}

		return [returnData];
	}
}

async function createPost(this: IExecuteFunctions, i: number): Promise<IDataObject> {
	const contentType = this.getNodeParameter('contentType', i) as string;
	const when = this.getNodeParameter('when', i) as string;
	const networks = this.getNodeParameter('networks', i, []) as string[];
	const additional = this.getNodeParameter('additionalFields', i, {}) as IDataObject;

	const body: IDataObject = {};

	if (contentType === 'thread') {
		const parts = (this.getNodeParameter('threadParts.parts', i, []) as Array<{ text: string }>)
			.map((part) => part.text)
			.filter((text) => typeof text === 'string' && text.trim() !== '');
		if (parts.length < 2 || parts.length > 25) {
			throw new NodeOperationError(this.getNode(), 'A thread needs between 2 and 25 parts', {
				itemIndex: i,
			});
		}
		body.thread = parts;
	} else {
		const text = this.getNodeParameter('text', i) as string;
		if (text.trim() === '') {
			throw new NodeOperationError(this.getNode(), 'Text is required', { itemIndex: i });
		}
		body.text = text;
	}

	if (when === 'scheduledAt') {
		const value = this.getNodeParameter('scheduledAt', i) as string;
		const parsed = new Date(String(value));
		if (Number.isNaN(parsed.getTime())) {
			throw new NodeOperationError(this.getNode(), 'Scheduled At is not a valid date and time', {
				itemIndex: i,
			});
		}
		body.scheduled_at = parsed.toISOString();
	} else if (when === 'now') {
		body.post_now = true;
	} else {
		body.next_slot = true;
	}

	if (networks.length > 0) body.networks = networks;

	if (additional.socialSet) body.social_set = additional.socialSet;

	if (additional.mediaUrls) {
		const urls = splitList(additional.mediaUrls as string);
		if (urls.length > 4) {
			throw new NodeOperationError(this.getNode(), 'At most 4 media URLs are allowed', {
				itemIndex: i,
			});
		}
		if (urls.length > 0) body.media_urls = urls;
	}

	const platformTexts: IDataObject = {};
	for (const network of ['linkedin', 'threads', 'bluesky', 'instagram', 'tiktok']) {
		const value = additional[`${network}Text`];
		if (typeof value === 'string' && value !== '') platformTexts[network] = value;
	}
	if (Object.keys(platformTexts).length > 0) body.platform_texts = platformTexts;

	const response = await supaBirdApiRequestFull.call(this, 'POST', '/posts', body, {}, i);

	if (response.statusCode === 202 && typeof response.body.job_id === 'string') {
		const job = await pollSupaBirdJob.call(this, response.body.job_id, POST_JOB_TIMEOUT_SECONDS, i);
		return (job.result as IDataObject | undefined) ?? job;
	}
	return response.body;
}

async function generateIdeas(this: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const writingStyle = this.getNodeParameter('writingStyle', i) as string;
	const numberOfPosts = this.getNodeParameter('numberOfPosts', i) as number;
	const additional = this.getNodeParameter('additionalFields', i, {}) as IDataObject;

	const body: IDataObject = {
		writing_style: writingStyle,
		idea_source: writingStyle === 'creators' ? 'creator' : 'user',
		number_of_posts: numberOfPosts,
	};

	if (writingStyle === 'creators') {
		const creators = splitList(this.getNodeParameter('creators', i) as string).map((name) =>
			name.replace(/^@/, ''),
		);
		if (creators.length === 0 || creators.length > 10) {
			throw new NodeOperationError(this.getNode(), 'Give between 1 and 10 creators', {
				itemIndex: i,
			});
		}
		body.creators = creators;
	}
	if (additional.instructions) body.instructions = additional.instructions;
	if (additional.socialSet) body.social_set = additional.socialSet;

	const response = await supaBirdApiRequestFull.call(this, 'POST', '/ideas', body, {}, i);
	const jobId = response.body.job_id;
	if (typeof jobId !== 'string') {
		// Unexpected: no job. Return what we got instead of failing silently.
		return [response.body];
	}

	const job = await pollSupaBirdJob.call(this, jobId, IDEAS_JOB_TIMEOUT_SECONDS, i);
	const posts = (job.posts ?? []) as IDataObject[];
	return posts.length > 0 ? posts : [job];
}

async function addPostingSlot(this: IExecuteFunctions, i: number): Promise<IDataObject> {
	const weekday = this.getNodeParameter('weekday', i) as string;
	const localTime = (this.getNodeParameter('localTime', i) as string).trim();
	const additional = this.getNodeParameter('additionalFields', i, {}) as IDataObject;

	if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(localTime)) {
		throw new NodeOperationError(
			this.getNode(),
			'Local Time must look like 09:30 (24-hour HH:MM)',
			{ itemIndex: i },
		);
	}

	const body: IDataObject = { weekday, local_time: localTime };
	if (additional.tagName) body.tag_name = additional.tagName;
	if (additional.socialSet) body.social_set = additional.socialSet;

	const calendar = await supaBirdApiRequest.call(this, 'POST', '/posting-slots', body, {}, i);

	// The API answers with the whole weekly calendar; point out the slot that was just added.
	const weekly = (calendar.weekly ?? []) as IDataObject[];
	const id = `${weekday}-${localTime.replace(':', '')}`;
	const createdSlot = weekly.find((slot) => slot.id === id);
	return createdSlot ? { created_slot: createdSlot, ...calendar } : calendar;
}
