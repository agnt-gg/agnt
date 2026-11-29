
import { marketplaceActions } from './marketplaceActions.js';
export { saveAssetLocally } from './marketplaceActions.js';

export default {
  namespaced: true,
  state: {
    marketplaceItems: [], // Renamed from marketplaceWorkflows
    marketplaceWorkflows: [], // Computed/filtered view for backward compatibility
    marketplaceAgents: [], // NEW
    marketplaceTools: [], // NEW
    marketplacePlugins: [], // NEW - Plugins from marketplace
    marketplaceSkills: [],
    featuredItems: [], // Renamed from featuredWorkflows
    featuredWorkflows: [], // Backward compatibility
    myPurchases: [],
    myInstalls: [], // NEW: User's installed items
    myPublishedItems: [], // Renamed from myPublishedWorkflows
    myPublishedWorkflows: [], // Backward compatibility
    myEarnings: null, // NEW: Earnings data
    lastEarningsFetched: null,
    lastPurchasesFetched: null,
    lastInstallsFetched: null,
    lastPublishedFetched: null,
    selectedItem: null, // Renamed from selectedWorkflow
    selectedWorkflow: null, // Backward compatibility

    /* ── MarketplaceShelf slice ──────────────────────────────────────────
       Deliberately SEPARATE from marketplaceItems. `fetchMarketplaceItems`
       sends the global `filters` to the server, so whatever the Marketplace
       screen was last filtered to decides what marketplaceItems contains — if
       the shelf read that, browsing to "tools only" and then opening Agents
       would show an empty shelf for no reason the user can see.

       The shelf therefore keeps its own unfiltered copy of the catalogue and
       its own status, and NEVER writes to `filters`. One fetch serves all five
       screens; scoping and search happen locally in the component. */
    shelfItems: [],
    shelfStatus: 'idle', // idle | loading | ready | error
    lastShelfFetched: null,

    filters: {
      assetType: 'all', // NEW: 'all', 'workflow', 'agent', 'tool'
      category: null,
      priceRange: 'all', // free, paid, all
      minRating: 0,
      tags: [],
      sortBy: 'popular', // popular, recent, rating, downloads, price-low, price-high
      search: '',
    },
    isLoading: false,
    error: null,
  },
  mutations: {
    SET_SHELF_ITEMS(state, items) {
      state.shelfItems = Array.isArray(items) ? items : [];
      state.lastShelfFetched = Date.now();
    },
    SET_SHELF_STATUS(state, status) {
      state.shelfStatus = status;
    },

    SET_MARKETPLACE_ITEMS(state, items) {
      state.marketplaceItems = items;
      // Update filtered views for backward compatibility
      state.marketplaceWorkflows = items.filter((i) => i.asset_type === 'workflow');
      state.marketplaceAgents = items.filter((i) => i.asset_type === 'agent');
      state.marketplaceTools = items.filter((i) => i.asset_type === 'tool');
      state.marketplacePlugins = items.filter((i) => i.asset_type === 'plugin');
      state.marketplaceSkills = items.filter((i) => i.asset_type === 'skill');
    },
    SET_MARKETPLACE_WORKFLOWS(state, workflows) {
      // Backward compatibility
      state.marketplaceWorkflows = workflows;
      state.marketplaceItems = workflows;
    },
    SET_FEATURED_ITEMS(state, items) {
      state.featuredItems = items;
      state.featuredWorkflows = items.filter((i) => i.asset_type === 'workflow');
    },
    SET_FEATURED_WORKFLOWS(state, workflows) {
      // Backward compatibility
      state.featuredWorkflows = workflows;
      state.featuredItems = workflows;
    },
    SET_MY_PURCHASES(state, purchases) {
      state.myPurchases = purchases;
    },
    SET_MY_PUBLISHED_ITEMS(state, items) {
      state.myPublishedItems = items;
      state.myPublishedWorkflows = items.filter((i) => i.asset_type === 'workflow');
    },
    SET_MY_PUBLISHED(state, workflows) {
      // Backward compatibility
      state.myPublishedWorkflows = workflows;
      state.myPublishedItems = workflows;
    },
    SET_SELECTED_ITEM(state, item) {
      state.selectedItem = item;
      state.selectedWorkflow = item; // Backward compatibility
    },
    SET_SELECTED_WORKFLOW(state, workflow) {
      // Backward compatibility
      state.selectedWorkflow = workflow;
      state.selectedItem = workflow;
    },
    UPDATE_FILTERS(state, filters) {
      state.filters = { ...state.filters, ...filters };
    },
    SET_LOADING(state, isLoading) {
      state.isLoading = isLoading;
    },
    SET_ERROR(state, error) {
      state.error = error;
    },
    CLEAR_ERROR(state) {
      state.error = null;
    },
    ADD_PUBLISHED_ITEM(state, item) {
      // Add newly published item to marketplace items
      state.marketplaceItems.push(item);

      // Update filtered views based on asset type
      if (item.asset_type === 'workflow') {
        state.marketplaceWorkflows.push(item);
      } else if (item.asset_type === 'agent') {
        state.marketplaceAgents.push(item);
      } else if (item.asset_type === 'tool') {
        state.marketplaceTools.push(item);
      } else if (item.asset_type === 'skill') {
        state.marketplaceSkills.push(item);
      }
    },
    SET_MY_EARNINGS(state, earnings) {
      state.myEarnings = earnings;
      state.lastEarningsFetched = Date.now();
    },
    SET_MY_INSTALLS(state, installs) {
      state.myInstalls = installs;
      state.lastInstallsFetched = Date.now();
    },
    SET_LAST_PURCHASES_FETCHED(state, timestamp) {
      state.lastPurchasesFetched = timestamp;
    },
    SET_LAST_PUBLISHED_FETCHED(state, timestamp) {
      state.lastPublishedFetched = timestamp;
    },
  },
  actions: marketplaceActions,
  getters: {
    shelfItems: (state) => state.shelfItems,
    shelfStatus: (state) => state.shelfStatus,
    /** Unfiltered catalogue narrowed to one asset type. */
    shelfItemsByType: (state) => (assetType) => state.shelfItems.filter((i) => i.asset_type === assetType),

    // NEW: Generic filtered items
    filteredMarketplaceItems: (state) => {
      return state.marketplaceItems;
    },
    // Backward compatibility
    filteredMarketplaceWorkflows: (state) => {
      return state.marketplaceWorkflows;
    },
    filteredMarketplaceAgents: (state) => {
      return state.marketplaceAgents;
    },
    filteredMarketplaceTools: (state) => {
      return state.marketplaceTools;
    },
    filteredMarketplacePlugins: (state) => {
      return state.marketplacePlugins;
    },
    filteredMarketplaceSkills: (state) => state.marketplaceSkills,
    isLoading: (state) => state.isLoading,
    error: (state) => state.error,
    selectedItem: (state) => state.selectedItem,
    selectedWorkflow: (state) => state.selectedWorkflow, // Backward compatibility
    filters: (state) => state.filters,
  },
};

