import type {
	IDataObject,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodePropertyOptions,
	INodeType,
	INodeTypeDescription,
	IPollFunctions,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';

import { loadSocialSetOptions, supaBirdApiRequest } from '../SupaBird/GenericFunctions';

/** The API accepts at most 25 on some lists (published), so every list uses 25. */
const PAGE_SIZE = 25;
/** Follow `next_cursor` only while a whole page is new, and never more than this many pages per poll. */
const MAX_PAGES_PER_POLL = 5;
/** How many already-seen ids are remembered in workflow static data. */
const MAX_REMEMBERED_IDS = 1000;

interface EventConfig {
	path: string;
	qs: IDataObject;
}

const EVENTS: Record<string, EventConfig> = {
	scheduledPost: { path: '/posts/scheduled', qs: {} },
	publishedPost: { path: '/posts/published', qs: {} },
	draft: { path: '/drafts', qs: {} },
	savedIdea: { path: '/saved-posts', qs: { source: 'ideas_lab' } },
};

interface StaticData extends IDataObject {
	initialized?: boolean;
	seenIds?: string[];
}

export class SupaBirdTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'SupaBird Trigger',
		name: 'supaBirdTrigger',
		icon: { light: 'file:supabird.svg', dark: 'file:supabird.dark.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: '={{$parameter["event"]}}',
		description: 'Starts the workflow when SupaBird has a new scheduled post, published post, draft or saved idea',
		defaults: {
			name: 'SupaBird Trigger',
		},
		polling: true,
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'supaBirdApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Event',
				name: 'event',
				type: 'options',
				default: 'scheduledPost',
				options: [
					{
						name: 'New Draft',
						value: 'draft',
						description: 'A new post appeared in Drafts',
					},
					{
						name: 'New Published Post',
						value: 'publishedPost',
						description: 'A post went live, with its public URLs',
					},
					{
						name: 'New Saved Idea',
						value: 'savedIdea',
						description: 'A new idea was saved from the Ideas Lab',
					},
					{
						name: 'New Scheduled Post',
						value: 'scheduledPost',
						description: 'A new post was scheduled',
					},
				],
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				options: [
					{
						displayName: 'Social Set Name or ID',
						name: 'socialSet',
						type: 'options',
						typeOptions: { loadOptionsMethod: 'getSocialSets' },
						default: '',
						description:
							'Only watch this social set. By default every social set is watched. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
					},
				],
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

	async poll(this: IPollFunctions): Promise<INodeExecutionData[][] | null> {
		const event = this.getNodeParameter('event') as string;
		const options = this.getNodeParameter('options', {}) as IDataObject;
		const config = EVENTS[event];

		const baseQs: IDataObject = { ...config.qs, limit: PAGE_SIZE };
		if (options.socialSet) baseQs.social_set = options.socialSet;

		const staticData = this.getWorkflowStaticData('node') as StaticData;
		const isManual = this.getMode() === 'manual';

		// Manual test run ("Fetch Test Event"): show the most recent item, keep no state.
		if (isManual) {
			const response = await supaBirdApiRequest.call(this, 'GET', config.path, {}, {
				...baseQs,
				limit: 1,
			});
			const latest = (response.data ?? []) as IDataObject[];
			return latest.length > 0 ? [this.helpers.returnJsonArray(latest)] : null;
		}

		const seen = new Set<string>(staticData.seenIds ?? []);
		const firstRun = staticData.initialized !== true;

		const newItems: IDataObject[] = [];
		const pageIds: string[] = [];
		let cursor: string | undefined;

		for (let page = 0; page < MAX_PAGES_PER_POLL; page++) {
			const qs = cursor ? { ...baseQs, cursor } : baseQs;
			const response = await supaBirdApiRequest.call(this, 'GET', config.path, {}, qs);
			const data = (response.data ?? []) as IDataObject[];

			let foundSeen = false;
			for (const item of data) {
				const id = String(item.id);
				pageIds.push(id);
				if (seen.has(id)) {
					foundSeen = true;
				} else {
					newItems.push(item);
				}
			}

			const nextCursor = typeof response.next_cursor === 'string' ? response.next_cursor : undefined;
			// First run only needs one page to learn what exists. Later runs stop as soon as
			// they reach something they have already seen (the list is newest first).
			if (firstRun || foundSeen || !response.has_more || !nextCursor) break;
			cursor = nextCursor;
		}

		// Remember ids, newest first, keeping previously seen ones behind them.
		const remembered = [...new Set([...pageIds, ...(staticData.seenIds ?? [])])].slice(
			0,
			MAX_REMEMBERED_IDS,
		);
		staticData.seenIds = remembered;
		staticData.initialized = true;

		// First run emits nothing: only items that appear after activation are events.
		if (firstRun || newItems.length === 0) return null;

		// API lists are newest first; emit oldest first so downstream order is chronological.
		return [this.helpers.returnJsonArray(newItems.reverse())];
	}
}
