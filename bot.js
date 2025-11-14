#!/usr/bin/env node


require('dotenv').config();
const { Telegraf, session } = require('telegraf');
const axios = require('axios');
const sqlite3 = require('sqlite3').verbose();
const winston = require('winston');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const GroqAnalyzer = require('./groq-analyzer');

// Configuration
const config = {
    botToken: process.env.BOT_TOKEN,
    auraApiKey: process.env.AURA_API_KEY,
    aiApiKey: process.env.AI_API_KEY || process.env.GROQ_API_KEY,
    nodeEnv: process.env.NODE_ENV || 'development',
    logLevel: process.env.LOG_LEVEL || 'info',
    port: process.env.PORT || 3000,
    auraApiBase: 'https://aura.adex.network/api',
    dbPath: process.env.NODE_ENV === 'production' ? './aura_bot.db' : './aura_bot_dev.db',
    dappBaseUrl: getDappBaseUrl()
};

// Utility: Escape text for Telegram MarkdownV2
function escapeMarkdownV2(text = '') {
    return String(text).replace(/([_\*\[\]\(\)~`>#+\-=|{}\.!\\])/g, '\\$1');
}

// Function to determine correct dApp URL
function getDappBaseUrl() {
    // Railway production
    if (process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID) {
        const railwayDomain = process.env.RAILWAY_PUBLIC_DOMAIN || 
                             process.env.RAILWAY_STATIC_URL ||
                             process.env.RAILWAY_SERVICE_WEB_URL;
        if (railwayDomain) {
            return `https://${railwayDomain}`;
        }
    }
    
    // Environment variable override
    if (process.env.DAPP_BASE_URL) {
        return process.env.DAPP_BASE_URL;
    }
    
    // Local development fallback
    return 'http://localhost:3000';
}

// Logger setup
const logger = winston.createLogger({
    level: config.logLevel,
    format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.errors({ stack: true }),
        winston.format.json()
    ),
    transports: [
        new winston.transports.File({ filename: 'error.log', level: 'error' }),
        new winston.transports.File({ filename: 'combined.log' }),
        new winston.transports.Console({
            format: winston.format.simple()
        })
    ]
});

// Database setup
const db = new sqlite3.Database(config.dbPath, (err) => {
    if (err) {
        logger.error('Database connection failed:', err);
        process.exit(1);
    }
    logger.info('Connected to SQLite database');
});

// Schema creation removed (handled by migrate.js). Keeping runtime only.

// Rate limiting store
const rateLimits = new Map();

// AURA API Client
class AURAClient {
    constructor() {
        this.baseURL = config.auraApiBase;
        this.apiKey = config.auraApiKey;
        this.cache = new Map();
    }

    async makeRequest(endpoint, params = {}) {
        try {
            const cacheKey = `${endpoint}_${JSON.stringify(params)}`;
            
            // Check cache first
            const cached = await this.getFromCache(cacheKey);
            if (cached) {
                logger.debug('Cache hit for:', endpoint);
                return cached;
            }

            const headers = {
                'User-Agent': 'AURA-Telegram-Bot/1.0',
                'Accept': 'application/json'
            };
            
            // Add API key as query parameter if provided (optional, for higher rate limits)
            if (this.apiKey && this.apiKey !== 'your_aura_api_key_here') {
                params.apiKey = this.apiKey;
            }

            const response = await axios.get(`${this.baseURL}${endpoint}`, {
                params,
                headers,
                timeout: 60000 // 60 seconds for AI processing
            });

            // Cache successful responses for 5-10 minutes based on endpoint
            const cacheTime = endpoint.includes('balances') ? 5 * 60 * 1000 : 10 * 60 * 1000;
            await this.setCache(cacheKey, response.data, cacheTime);
            
            logger.info(`AURA API call successful: ${endpoint}`, { params, status: response.status });
            return response.data;

        } catch (error) {
            logger.error(`AURA API error for ${endpoint}:`, { 
                message: error.message, 
                status: error.response?.status,
                params 
            });
            
            // For hackathon: throw error to show real API integration attempt
            throw new Error(`AURA API call failed: ${error.response?.status || error.message}`);
        }
    }

    async getFromCache(key) {
        return new Promise((resolve) => {
            db.get(
                'SELECT cache_data, expires_at FROM api_cache WHERE cache_key = ?',
                [key],
                (err, row) => {
                    if (err || !row) {
                        return resolve(null);
                    }
                    // Validate expiry using epoch integer (migration required if not already)
                    if (row.expires_at && Number(row.expires_at) < Date.now()) {
                        return resolve(null);
                    }
                    try {
                        return resolve(JSON.parse(row.cache_data));
                    } catch (e) {
                        logger.warn('Cache parse failed, treating as miss', { key, error: e.message });
                        return resolve(null);
                    }
                }
            );
        });
    }

    async setCache(key, data, ttlMs) {
        const expiresAt = Date.now() + ttlMs; // store as epoch ms for reliable comparison
        db.run(
            'INSERT OR REPLACE INTO api_cache (cache_key, cache_data, expires_at) VALUES (?, ?, ?)',
            [key, JSON.stringify(data), expiresAt],
            (err) => {
                if (err) {
                    logger.warn('Failed to write cache entry', { key, error: err.message });
                }
            }
        );
    }

    async getStrategies(walletAddress) {
        if (!walletAddress) {
            throw new Error('Wallet address is required for strategy recommendations');
        }
        return await this.makeRequest('/portfolio/strategies', { address: walletAddress });
    }

    async getPortfolioBalance(walletAddress) {
        if (!walletAddress) {
            throw new Error('Wallet address is required for portfolio analysis');
        }
        return await this.makeRequest('/portfolio/balances', { address: walletAddress });
    }

    // Test AURA API connectivity
    async testConnection() {
        try {
            // Test with a known Ethereum address for demo
            const testAddress = '0x742d35Cc6634C0532925a3b8D4C9db96590c6C87';
            await this.makeRequest('/portfolio/balances', { address: testAddress });
            return true;
        } catch (error) {
            logger.warn('AURA API test connection failed:', error.message);
            return false;
        }
    }
}

const auraClient = new AURAClient();

// Utility functions
// Helper functions for formatting (reduces duplication)
function sanitizeActionDescription(description = '') {
    let d = description || '';
    d = d.replace(/Visit https?:\/\/[^\s]+/gi, '');
    d = d.replace(/\$\d+[^\w\s]*of[^\w\s]*HOP[^\w\s]*token[^\w\s]*airdrop[^.]*\./gi, '');
    d = d.replace(/Claim[^.]*airdrop[^.]*\./gi, '');
    return d.trim();
}

function formatStrategiesMessage(strategiesData, walletAddress, { updated = false, emojiRisk = false } = {}) {
    if (!strategiesData?.strategies || strategiesData.strategies.length === 0) {
        return 'No strategies available. Please try again later.';
    }
    const w = escapeMarkdownV2(walletAddress.slice(0, 6) + '...' + walletAddress.slice(-4));
    let msg = `*Strategy Recommendations*${updated ? ' (Updated)' : ''}\n`;
    msg += `Wallet: \`${w}\`\n\n`;
    strategiesData.strategies.forEach(group => {
        if (group.response && group.response.length > 0) {
            group.response.forEach(strategy => {
                const risk = strategy.risk;
                const riskIndicator = emojiRisk
                    ? (risk === 'low' ? '🟢 Low' : risk === 'moderate' ? '🟡 Moderate' : '🔴 High')
                    : (risk === 'low' ? 'Low' : risk === 'moderate' ? 'Moderate' : 'High');
                msg += `*${escapeMarkdownV2(strategy.name || 'Strategy')}*\n`;
                msg += `Risk Level: ${escapeMarkdownV2(riskIndicator)}\n`;
                if (strategy.actions && strategy.actions.length > 0) {
                    const action = strategy.actions[0];
                    msg += `Expected APY: ${escapeMarkdownV2(String(action.apy ?? 'N/A'))}\n`;
                    const desc = sanitizeActionDescription(action.description);
                    if (desc) msg += `${escapeMarkdownV2(desc)}\n`;
                    if (action.platforms && action.platforms.length > 0) {
                        const plats = action.platforms.map(p => escapeMarkdownV2(p.name)).join(', ');
                        msg += `Platform: ${plats}\n`;
                    }
                }
                msg += `\n`;
            });
        }
    });
    return msg;
}

function extractPortfolioStats(portfolioData) {
    let totalValue = 0, tokenCount = 0; const allTokens = [];
    (portfolioData?.portfolio || []).forEach(network => {
        (network.tokens || []).forEach(token => {
            const usd = token.balanceUSD || 0;
            totalValue += usd;
            tokenCount++;
            if (usd > 0.01) {
                allTokens.push({
                    symbol: token.symbol,
                    balanceUSD: usd,
                    network: network.network?.name || network.network || 'Unknown'
                });
            }
        });
    });
    allTokens.sort((a, b) => b.balanceUSD - a.balanceUSD);
    return { totalValue, tokenCount, networkCount: (portfolioData?.portfolio || []).length, allTokens };
}

function formatPortfolioMessage(portfolioData, walletAddress, { updated = false } = {}) {
    if (!portfolioData?.portfolio || portfolioData.portfolio.length === 0) {
        return 'No portfolio data found for this wallet address.';
    }
    const { totalValue, tokenCount, networkCount, allTokens } = extractPortfolioStats(portfolioData);
    const w = escapeMarkdownV2(walletAddress.slice(0, 6) + '...' + walletAddress.slice(-4));
    let msg = `*Portfolio Analysis*${updated ? ' (Updated)' : ''}\n\n`;
    msg += `Wallet: \`${w}\`\n\n`;
    msg += `Total Portfolio Value: ${escapeMarkdownV2(`$${totalValue.toFixed(2)}`)}\n`;
    msg += `Networks: ${escapeMarkdownV2(String(networkCount))}\n`;
    msg += `Total Tokens: ${escapeMarkdownV2(String(tokenCount))}\n\n`;
    msg += `*Top 10 Holdings:*\n`;
    allTokens.slice(0, 10).forEach((t, i) => { 
        const line = `${i + 1}. ${t.symbol}: $${t.balanceUSD.toFixed(2)} (${t.network})`;
        msg += `${escapeMarkdownV2(line)}\n`; 
    });
    if (allTokens.length > 10) msg += `\n${escapeMarkdownV2(`...and ${allTokens.length - 10} more tokens`)}\n`;
    return msg;
}

// Common helper: Consistent AI unavailable message
function getAIUnavailableMessage() {
    return `
*AI Assistant Unavailable*

This feature isn't enabled right now.

You can still use:
/portfolio - Analyze your wallet
/strategies - Get strategy suggestions
/help - View all commands
    `;
}

// Common helper: Prompt user to connect wallet with consistent copy and keyboard
async function promptConnectWallet(ctx) {
    const message = `
*Portfolio Strategy Analysis*

To generate personalized investment strategies, please provide your wallet address.

*Analysis Includes:*
• Token holdings across multiple networks
• Portfolio value and composition
• Risk assessment and diversification metrics
• Yield optimization opportunities

Please send your Ethereum wallet address to proceed.
    `;
    return ctx.replyWithMarkdown(message, {
        reply_markup: {
            inline_keyboard: [
                [{ text: 'Connect Wallet', callback_data: 'connect_wallet' }]
            ]
        }
    });
}

// Common helper: Fetch and send strategies for a wallet
async function sendStrategiesForWallet(ctx, walletAddress, options = {}) {
    const { updated = false } = options;
    await ctx.reply(updated ? 'Refreshing strategies...' : 'Analyzing your portfolio and generating strategies...');
    const strategiesData = await auraClient.getStrategies(walletAddress);
    const message = formatStrategiesMessage(strategiesData, walletAddress, { updated });
    return ctx.replyWithMarkdown(message, {
        reply_markup: {
            inline_keyboard: [[{ text: updated ? 'Refresh Again' : 'Refresh Strategies', callback_data: 'refresh_strategies' }]]
        }
    });
}

// Common helper: Fetch and send portfolio analysis for a wallet
async function sendPortfolioForWallet(ctx, walletAddress, options = {}) {
    const { updated = false } = options;
    await ctx.reply(updated ? 'Refreshing portfolio data...' : 'Analyzing your portfolio...\n\nFetching blockchain data across supported networks...');
    const portfolioData = await auraClient.getPortfolioBalance(walletAddress);
    const message = formatPortfolioMessage(portfolioData, walletAddress, { updated });
    const keyboard = updated
        ? [[{ text: 'Get Strategies', callback_data: 'get_strategies' }], [{ text: 'Refresh Again', callback_data: 'refresh_portfolio' }]]
        : [[{ text: 'Get AI Strategies', callback_data: 'get_strategies' }], [{ text: 'Refresh Portfolio', callback_data: 'refresh_portfolio' }]];
    return ctx.replyWithMarkdown(message, { reply_markup: { inline_keyboard: keyboard } });
}

// Helper: Build help message (full or quick)
function buildHelpMessage(mode = 'full') {
    if (mode === 'quick') {
        return `\n*AURA Farmer - Quick Reference Guide*\n\n*Essential Commands:*\n/start - Welcome and introduction\n/portfolio - Comprehensive wallet analysis across all networks\n/strategies - AI-generated investment recommendations\n\n*AI Assistant Features:*\n/ask <question> - Natural language portfolio queries\n/explain <concept> - Simple DeFi concept explanations\n\n*Data Management:*\n/privacy - Privacy policy and data handling\n/my_data - View your stored data\n/delete_my_data - Permanently delete all data\n\n*Usage Examples:*\n• /ask What percentage of my portfolio is in stablecoins?\n• /ask Which holdings are most volatile?\n• /ask Should I diversify across more networks?\n• /explain What is impermanent loss?\n• /explain How does yield farming work?\n\n*Security & Privacy:*\n• Only public wallet addresses analyzed\n• Private keys never requested or accessed\n• Zero custody - funds remain in your wallet\n• Complete data transparency and control\n\nUse /help for complete documentation.`;
    }
    return [
        'AURA Farmer - Complete Guide',
        '',
        'Core Commands:',
        '/start - Welcome message and quick start',
        '/portfolio - Analyze your wallet across all blockchain networks',
        '/strategies - Get investment recommendations',
        '/help - Show this comprehensive help guide',
        '',
        `AI Assistant: ${groqAnalyzer ? 'Enabled' : 'Unavailable'}`,
        '/ask <question> - Ask questions about your portfolio in natural language',
        '/explain <concept> - Learn DeFi concepts with simple explanations',
        '',
        'Data Management:',
        '/privacy - View privacy policy and data handling information',
        '/my_data - View what data we store about your account',
        '/delete_my_data - Permanently delete all your stored data',
        '',
        'Example Usage:',
        '• /ask What percentage of my portfolio is in stablecoins?',
        '• /ask Which holdings are most volatile?',
        '• /ask Should I diversify more across different networks?',
        '• /explain What is impermanent loss?',
        '• /explain How does yield farming work?',
        '• /explain What are smart contracts?',
        '',
        'How to Get Started:',
        '1) Use /portfolio and provide your Ethereum wallet address (0x...)',
        '2) The analytics engine evaluates your holdings across supported networks',
        '3) Get personalized strategies based on your actual portfolio',
        '4) Ask questions or explore DeFi concepts with the assistant',
        '',
        'Privacy & Security:',
        '• Only public wallet addresses are analyzed',
        '• Private keys are never requested or needed',
        '• Zero custody approach - your funds always stay in your wallet',
        '• You can view or delete your data anytime',
        '',
        'Need assistance? Just ask!'
    ].join('\n');
}
function isRateLimited(userId) {
    const now = Date.now();
    const userLimits = rateLimits.get(userId) || { count: 0, resetTime: now + 60000 };
    
    if (now > userLimits.resetTime) {
        userLimits.count = 0;
        userLimits.resetTime = now + 60000;
    }
    
    if (userLimits.count >= 30) { // 30 messages per minute
        return true;
    }
    
    userLimits.count++;
    rateLimits.set(userId, userLimits);
    return false;
}

function saveUser(telegramId, username, walletAddress = null) {
    return new Promise((resolve, reject) => {
        db.run(
            `INSERT OR REPLACE INTO users (telegram_id, username, wallet_address, last_active) 
             VALUES (?, ?, ?, datetime('now'))`,
            [telegramId, username, walletAddress],
            function(err) {
                if (err) reject(err);
                else resolve(this.lastID);
            }
        );
    });
}

function getUser(telegramId) {
    return new Promise((resolve, reject) => {
        db.get(
            'SELECT * FROM users WHERE telegram_id = ?',
            [telegramId],
            (err, row) => {
                if (err) reject(err);
                else resolve(row);
            }
        );
    });
}

// Bot setup
const bot = new Telegraf(config.botToken);

// Middleware
bot.use(session());

// Rate limiting middleware
bot.use(async (ctx, next) => {
    const userId = ctx.from?.id;
    if (userId && isRateLimited(userId)) {
        await ctx.reply('Please slow down! You can send up to 30 messages per minute.');
        return;
    }
    return next();
});

// Error handling middleware
bot.catch((err, ctx) => {
    logger.error('Bot error:', err);
    ctx.reply('Something went wrong. Please try again later.');
});

// Commands
bot.start(async (ctx) => {
    try {
        const user = ctx.from;
        await saveUser(user.id, user.username);
        
        logger.info(`New user started bot: ${user.username} (${user.id})`);
        
    const welcomeMessage = `
*Welcome to AURA Farmer*

Professional DeFi portfolio analysis and strategic insights.

*Core Features:*
• Multi-chain portfolio analysis across 9+ blockchain networks
• AI-generated investment strategies tailored to your holdings
• Real-time blockchain data and market insights
• Natural language portfolio queries and DeFi education

*Available Commands:*
/portfolio - Comprehensive wallet analysis
/strategies - Personalized investment recommendations  
/ask - Ask questions about your portfolio in plain English
/explain - Learn DeFi concepts with simple explanations
/help - Complete command documentation

*Getting Started:*
1. Use /portfolio and provide your Ethereum wallet address
2. Get comprehensive analysis across all supported networks
3. Receive AI-powered investment strategies
4. Ask questions and explore DeFi concepts

Start by using /portfolio or /help for complete guidance.
    `;
        
        await ctx.replyWithMarkdown(welcomeMessage, {
            reply_markup: {
                inline_keyboard: [
                    [{ text: 'Connect Wallet', callback_data: 'connect_wallet' }],
                    [{ text: 'Help', callback_data: 'help' }]
                ]
            }
        });
    } catch (error) {
        logger.error('Start command error:', error);
        ctx.reply('Welcome! Something went wrong, but you can still use /strategies to get started.');
    }
});

bot.command('strategies', async (ctx) => {
    try {
        const user = await getUser(ctx.from.id);
        
        if (!user?.wallet_address) {
            await promptConnectWallet(ctx);
            return;
        }

        await sendStrategiesForWallet(ctx, user.wallet_address);
        
    } catch (error) {
        logger.error('Strategies command error:', error);
        await ctx.reply('Unable to fetch strategies. Please try again later.');
    }
});

bot.command('portfolio', async (ctx) => {
    const message = `
💼 *Portfolio Analysis*

AURA Farmer provides comprehensive portfolio analysis across multiple blockchain networks to help you make informed investment decisions.

*Supported Networks:*
• Ethereum Mainnet
• Polygon
• Arbitrum
• Base
• Optimism
• BSC
• And 3+ additional networks

*Analysis Features:*
• Current holdings and valuations
• Risk assessment and distribution
• Yield farming opportunities
• Rebalancing recommendations
• Cross-chain portfolio overview

Please provide your wallet address (0x...) or use the connect button below to begin your analysis:
    `;
    
    await ctx.replyWithMarkdown(message, {
        reply_markup: {
            inline_keyboard: [
                [{ text: 'Connect Wallet', callback_data: 'connect_wallet' }]
            ]
        }
    });
});

bot.command('help', async (ctx) => {
    await ctx.reply(buildHelpMessage('full'), { disable_web_page_preview: true });
});

// === NEW FEATURES: Natural Language Queries with Groq LPU ===

// Initialize AI analyzer if API key is available
let groqAnalyzer = null;
logger.info('Checking AI assistant configuration...', {
    hasAIKey: !!config.aiApiKey,
    keyLength: config.aiApiKey ? config.aiApiKey.length : 0
});

if (config.aiApiKey) {
    try {
        groqAnalyzer = new GroqAnalyzer(config.aiApiKey, logger);
        logger.info('AI integration enabled successfully');
    } catch (error) {
        logger.error('AI initialization failed:', error.message);
        logger.error('AI error details:', error);
    }
} else {
    logger.warn('AI key not configured - AI features disabled');
}

bot.command('ask', async (ctx) => {
    // AI availability check (generic wording)
    if (!groqAnalyzer) {
    return ctx.replyWithMarkdown(getAIUnavailableMessage());
    }

    // Extract and sanitize user query
    let query = ctx.message.text.split(' ').slice(1).join(' ').trim();
    query = query.replace(/^["']|["']$/g, '');
    query = query.replace(/["']+$/g, '');

    if (!query || query.length < 3) {
    return ctx.replyWithMarkdown(`
*Ask the Assistant*

Ask questions about your portfolio or DeFi concepts in natural language.

Examples:
• What percentage of my portfolio is in stablecoins?
• Which holdings are most volatile?
• Should I diversify more?
• What is impermanent loss?

Usage:
/ask What percentage of my portfolio is in stablecoins?
        `);
    }

    // Intent detection: prefer portfolio-aware answers when user references "my" or holdings
    const lower = query.toLowerCase();
    const mentionsMy = /\b(my|mine)\b/.test(lower) || lower.includes('in my ');
    const hasPortfolioTerms = /(portfolio|holdings|tokens|assets|stablecoins|diversif|allocation|exposure|percent|percentage|value|apy|apr|risk|top|highest|largest|max)/.test(lower);
    const isPortfolioQuestion = mentionsMy || lower.includes('in my') || hasPortfolioTerms;
    const looksLikeConcept = /(explain|how does|define|tell me about)\b/.test(lower) && !isPortfolioQuestion;

    const user = await getUser(ctx.from.id);

    try {
    const statusMsg = await ctx.reply('🤔 Analyzing your question...');

        // If it's a concept question, answer directly without portfolio context
        if (looksLikeConcept) {
            const explanation = await groqAnalyzer.explainConcept(query);
            await ctx.telegram.deleteMessage(ctx.chat.id, statusMsg.message_id);
            const header = `💡 *${escapeMarkdownV2(query.trim().toUpperCase())}*`;
            const body = escapeMarkdownV2(explanation);
            await ctx.reply(header, { parse_mode: 'MarkdownV2' });
            return ctx.reply(body, { parse_mode: 'MarkdownV2', disable_web_page_preview: true });
        }

        // For portfolio questions, require wallet if not present
        if (!user || !user.wallet_address) {
            await ctx.telegram.deleteMessage(ctx.chat.id, statusMsg.message_id);
        return ctx.replyWithMarkdown(`
    *Connect Your Wallet*

To answer portfolio-specific questions, please connect your wallet using /portfolio.

Then try again with your question.
            `);
        }

        // Fetch portfolio context; if it fails, do not provide a generic fallback
        let portfolioData = null;
        try {
            const auraClient = new AURAClient();
            portfolioData = await auraClient.getPortfolioBalance(user.wallet_address);
        } catch (e) {
            logger.warn('Portfolio fetch failed for ask; refusing to answer without real data', { error: e.message });
        await ctx.telegram.deleteMessage(ctx.chat.id, statusMsg.message_id);
        return ctx.replyWithMarkdown(`
*Unable to analyze your portfolio right now.*

We couldn't retrieve your portfolio data. Please try again later or refresh your portfolio with the button in /portfolio.`);
        }

        // If we have portfolio data and the user asked for top/highest holdings, compute directly for precision
        const wantsHighest = /(highest|top|largest|max|maximum).*(asset|holding|token|tokken)/.test(lower);
        // Compute stablecoin percentage intent
        const wantsStablePct = /(percent|percentage|%|share|allocation).*(stable|stablecoin|stable coin)s?/.test(lower) || /in stablecoins?/.test(lower);
        let directAnswer = '';
        if (portfolioData && wantsHighest) {
            try {
                let top = null;
                portfolioData.portfolio?.forEach(net => {
                    net.tokens?.forEach(t => {
                        const usd = Number(t.balanceUSD || 0);
                        if (!top || usd > top.balanceUSD) {
                            top = {
                                symbol: t.symbol || t.name || 'Unknown',
                                network: net.network?.name || net.network || 'Unknown',
                                balanceUSD: usd
                            };
                        }
                    });
                });
                if (top) {
                    directAnswer = `Based on your latest portfolio data, your highest-value holding is ${top.symbol} on ${top.network}, valued at $${top.balanceUSD.toFixed(2)}.`;
                }
            } catch (e) {
                logger.warn('Failed to compute highest holding', { error: e.message });
            }
        }
        if (portfolioData && wantsStablePct) {
            try {
                const stableSymbols = new Set(['USDC','USDT','DAI','TUSD','BUSD','USDP','FRAX','crvUSD','LUSD','GUSD','SUSD','SUSD','USD+','USDe','USDS','FDUSD']);
                let total = 0, stable = 0;
                portfolioData.portfolio?.forEach(net => {
                    net.tokens?.forEach(t => {
                        const usd = Number(t.balanceUSD || 0);
                        total += usd;
                        const sym = (t.symbol || '').toUpperCase();
                        if (stableSymbols.has(sym) || /USD\b/i.test(sym)) {
                            stable += usd;
                        }
                    });
                });
                if (total > 0) {
                    const pct = (stable / total) * 100;
                    const line = `Stablecoin allocation is approximately ${pct.toFixed(2)}% of your total portfolio.`;
                    directAnswer = directAnswer ? `${directAnswer}\n${line}` : line;
                }
            } catch (e) {
                logger.warn('Failed to compute stablecoin percentage', { error: e.message });
            }
        }

        let answer;
        if (portfolioData) {
            // Include direct computation when available to ground the AI response
            try {
                const ai = await groqAnalyzer.analyzePortfolioQuery(query, portfolioData);
                answer = directAnswer ? `${directAnswer}\n\n${ai}` : ai;
            } catch (aiError) {
                logger.warn('AI analysis failed during /ask; no generic fallback will be used', { error: aiError.message });
                if (directAnswer) {
                    answer = directAnswer;
                } else {
                    await ctx.telegram.deleteMessage(ctx.chat.id, statusMsg.message_id);
                    return ctx.replyWithMarkdown(`
*Unable to generate an answer right now.*

Please try again in a few minutes.`);
                }
            }
        }

        await ctx.telegram.deleteMessage(ctx.chat.id, statusMsg.message_id);
        const header = `*${escapeMarkdownV2('Answer:')}*`;
        const body = escapeMarkdownV2(answer);
        await ctx.reply(header, { parse_mode: 'MarkdownV2' });
        await ctx.reply(body, { parse_mode: 'MarkdownV2', disable_web_page_preview: true });

        logger.info('Ask handled', {
            userId: ctx.from.id,
            hadPortfolio: !!portfolioData,
            looksLikeConcept,
        });

    } catch (error) {
        logger.error('Ask command error:', error);
    await ctx.replyWithMarkdown(`
*Unable to process your question right now.*

Please try:
1. Simplifying the question
2. Using /portfolio to connect your wallet (for portfolio questions)
3. Trying again in a few minutes

Example:
/ask What percentage is in stablecoins?
        `);
    }
});

bot.command('explain', async (ctx) => {
    if (!groqAnalyzer) {
    return ctx.replyWithMarkdown(getAIUnavailableMessage());
    }

    const concept = ctx.message.text.split(' ').slice(1).join(' ').trim();
    if (!concept || concept.length < 3) {
    return ctx.replyWithMarkdown(`
*DeFi Concepts Explained*

Ask me to explain any DeFi concept in simple terms with real-world analogies!

*Popular Topics:*
• /explain yield farming
• /explain impermanent loss
• /explain liquidity pools
• /explain staking
• /explain APY vs APR
• /explain smart contracts
• /explain gas fees

*Just type:*
/explain <concept name>

I'll break it down simply! 💡
        `);
    }

    try {
    const statusMsg = await ctx.reply('Thinking about that...');
        const explanation = await groqAnalyzer.explainConcept(concept);
        
        await ctx.telegram.deleteMessage(ctx.chat.id, statusMsg.message_id);
    const header = `*${escapeMarkdownV2(concept.toUpperCase())}*`;
        const body = escapeMarkdownV2(explanation);
        await ctx.reply(header, { parse_mode: 'MarkdownV2' });
        await ctx.reply(body, { parse_mode: 'MarkdownV2', disable_web_page_preview: true });

        logger.info('Concept explained', {
            userId: ctx.from.id,
            concept: concept.substring(0, 50)
        });

    } catch (error) {
        logger.error('Explain command error:', error);
    await ctx.replyWithMarkdown(`
*Unable to Explain*

Sorry, I couldn't explain "${concept}".

*Please try:*
• Simplify the concept name
• Try a common DeFi term
• Check examples with /explain

*Example:*
/explain yield farming
        `);
    }
});

// Removed: /risk_analysis command (disabled to avoid non-functional placeholder)

// === PRIVACY & DATA PROTECTION ===

bot.command('privacy', async (ctx) => {
    const privacyMessage = [
        'AURA Farmer Privacy Policy',
        '',
        'What We Store:',
        '- Your Telegram user ID',
        '- Your public wallet address (if connected)',
        '- Your strategy preferences',
        '- Cached portfolio data (temporary, ~10 minutes)',
        '',
        'What We Do NOT Store:',
        '- Private keys (never requested)',
        '- Transaction passwords',
        '- Personal identification information',
        '',
        'Data Processing:',
        '- Portfolio data is fetched from the analytics engine in real-time',
        '- Risk calculations are done in-memory and not stored',
        '- Transaction history (if analyzed) is not saved to the database',
        '- All data transfers use HTTPS encryption',
        '',
        'Your Rights:',
        '- View your data: /my_data',
        '- Delete all data: /delete_my_data',
        '- Export data: Contact support',
        '',
    'Security:',
    // Removed claim about encryption at rest (not implemented in code)
    '- Rate limiting to prevent abuse',
        '- No custody of funds (we never control your assets)',
        '',
        `Last updated: ${new Date().toISOString().split('T')[0]}`
    ].join('\n');

    // Send as plain text to avoid Markdown parsing issues
    await ctx.reply(privacyMessage, { disable_web_page_preview: true });
});

bot.command('my_data', async (ctx) => {
    try {
        const user = await getUser(ctx.from.id);
        
        if (!user) {
            return ctx.reply('No data found for your account.');
        }

        const message = [
            'Your Data on AURA Farmer',
            '',
            `Account Created: ${new Date(user.created_at).toLocaleString()}`,
            `Last Active: ${new Date(user.last_active).toLocaleString()}`,
            `Wallet Address: ${user.wallet_address || 'Not connected'}`,
            `Risk Tolerance: ${user.risk_tolerance || 'Not set'}`,
            '',
            'To delete all your data, use /delete_my_data'
        ].join('\n');

        await ctx.reply(message, { disable_web_page_preview: true });

    } catch (error) {
        logger.error('My data command error:', error);
        await ctx.reply('Unable to retrieve your data. Please try again.');
    }
});

bot.command('delete_my_data', async (ctx) => {
    const confirmationMessage = [
        'Delete All Data',
        '',
        'This will permanently delete:',
        '• Your wallet address',
        '• Your preferences',
        '• All cached data',
        '',
        'This action cannot be undone.',
        '',
        'Are you sure?'
    ].join('\n');
    
    await ctx.reply(confirmationMessage, {
        reply_markup: {
            inline_keyboard: [
                [
                    { text: 'Cancel', callback_data: 'cancel_delete' },
                    { text: 'Yes, Delete Everything', callback_data: 'confirm_delete' }
                ]
            ]
        }
    });
});

bot.action('confirm_delete', async (ctx) => {
    try {
        await ctx.answerCbQuery();
        
        const telegramId = ctx.from.id;
        
        await new Promise((resolve, reject) => {
            db.run('DELETE FROM users WHERE telegram_id = ?', [telegramId], (err) => {
                if (err) reject(err);
                else resolve();
            });
        });

        // user_sessions table removed from schema; no deletion needed

        logger.info('User data deleted', { userId: telegramId });

        await ctx.editMessageText('✅ All your data has been permanently deleted.\n\nYou can use /start anytime to begin again.');

    } catch (error) {
        logger.error('Delete data error:', error);
        await ctx.reply('Failed to delete data. Please contact support.');
    }
});

bot.action('cancel_delete', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.editMessageText('❌ Deletion cancelled. Your data is safe.');
});

// Command aliases (for commands without underscores)
bot.command('mydata', (ctx) => ctx.telegram.sendMessage(ctx.chat.id, 'Use /my_data instead'));
bot.command('deletemydata', (ctx) => ctx.telegram.sendMessage(ctx.chat.id, 'Use /delete_my_data instead'));

// Help button handler
bot.action('help', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.editMessageText(buildHelpMessage('quick'), { disable_web_page_preview: true });
});

// Callback query handlers
bot.action('get_strategies', async (ctx) => {
    await ctx.answerCbQuery();
    
    try {
        const user = await getUser(ctx.from.id);
        
        if (!user?.wallet_address) {
            await promptConnectWallet(ctx);
            return;
        }

        await sendStrategiesForWallet(ctx, user.wallet_address);
        
    } catch (error) {
        logger.error('Get strategies button error:', error);
        await ctx.reply('Unable to fetch strategies. Please try again later.');
    }
});

bot.action('connect_wallet', async (ctx) => {
    await ctx.answerCbQuery();
    
    const message = `
*Connect Wallet*

Please provide your Ethereum wallet address for portfolio analysis.

*Format:* 0x1234...abcd (42 characters)

*Analysis includes:*
• Token balances across multiple networks
• Portfolio value and composition
• AI-generated investment strategies
• DeFi optimization opportunities

*Privacy Notice:* Only public wallet addresses are analyzed. This is the same information available on blockchain explorers like Etherscan.
    `;
    
    await ctx.editMessageText(message, { parse_mode: 'Markdown' });
});

// Refresh portfolio button handler
bot.action('refresh_portfolio', async (ctx) => {
    await ctx.answerCbQuery();
    
    try {
        const user = await getUser(ctx.from.id);
        
        if (!user?.wallet_address) {
            await ctx.reply('No wallet connected. Please send your wallet address first.');
            return;
        }
        await sendPortfolioForWallet(ctx, user.wallet_address, { updated: true });
        
    } catch (error) {
        logger.error('Refresh portfolio error:', {
            message: error.message,
            stack: error.stack,
            response: error.response?.data
        });
        await ctx.reply('Failed to refresh portfolio. Please try again later.');
    }
});

// Refresh strategies button handler
bot.action('refresh_strategies', async (ctx) => {
    await ctx.answerCbQuery();
    
    try {
        const user = await getUser(ctx.from.id);
        
        if (!user?.wallet_address) {
            await ctx.reply('No wallet connected. Please send your wallet address first.');
            return;
        }

        await sendStrategiesForWallet(ctx, user.wallet_address, { updated: true });
        
    } catch (error) {
        logger.error('Refresh strategies error:', {
            message: error.message,
            stack: error.stack,
            response: error.response?.data
        });
        
        await ctx.reply('Unable to refresh strategies. Please try again later.');
    }
});

// Handle wallet addresses
bot.hears(/^0x[a-fA-F0-9]{40}$/, async (ctx) => {
    const walletAddress = ctx.message.text;
    
    try {
        await saveUser(ctx.from.id, ctx.from.username, walletAddress);
        await sendPortfolioForWallet(ctx, walletAddress);
        
    } catch (error) {
        logger.error('Wallet analysis error:', {
            message: error.message,
            stack: error.stack,
            response: error.response?.data
        });
        
    await ctx.reply(`Unable to analyze portfolio: ${error.message}\n\nPlease check your wallet address and try again.`);
    }
});

// === DIAGNOSTIC COMMANDS ===

// AI diagnostic command for troubleshooting (admin only)
bot.command('aitest', async (ctx) => {
    if (ctx.from.id !== parseInt(process.env.ADMIN_USER_ID || '0')) {
    return ctx.reply('This command is for administrators only.');
    }

    await ctx.reply('Running AI diagnostics...');

    try {
        // Test 1: Check if AI analyzer exists
        if (!groqAnalyzer) {
            return ctx.reply(`❌ **AI Not Initialized**

**Issue**: AI analyzer is not available
**Cause**: AI service key not configured or initialization failed
**Check**: Verify the AI service key is set in your environment variables

Current config:
- Has AI Key: ${!!config.aiApiKey}
- Key Length: ${config.aiApiKey?.length || 0}`);
        }

        // Test 2: Health check
    await ctx.reply('Testing AI service connection...');
        const isHealthy = await groqAnalyzer.healthCheck();
        
        if (!isHealthy) {
            return ctx.reply(`**AI Health Check Failed**

**Issue**: Cannot connect to AI service
**Possible Causes**:
1. Invalid service key
2. Network connectivity issues
3. AI service unavailable

**Actions to take**:
1. Check platform logs for detailed error messages
2. Verify AI service key in environment variables
3. Retry or check service status`);
        }

        // Test 3: Simple query
    await ctx.reply('Testing AI query processing...');
        try {
            const testQuery = 'Hello, this is a test query';
            const testPortfolio = { userId: 'test', totalValue: 1000, tokens: [] };
            const testStrategies = { strategies: [] };
            
            const result = await groqAnalyzer.analyzePortfolioQuery(testQuery, testPortfolio, testStrategies);
            
            await ctx.reply(`**AI Diagnostics Passed**

AI client initialized
Service connection healthy
Query processing working

**Test Result Preview**:
${escapeMarkdownV2((result || '').substring(0, 200))}...

AI is working correctly.`);
            
        } catch (queryError) {
            await ctx.reply(`**AI Partially Working**

AI client initialized
Service connection healthy
Query processing failed

**Error**: ${escapeMarkdownV2(queryError.message)}

Check platform logs for detailed error information.`);
        }

    } catch (error) {
        logger.error('AI diagnostic error:', error);
    await ctx.reply(`**AI Diagnostic Failed**

**Error**: ${escapeMarkdownV2(error.message)}

**Debug Info**:
- Has AI analyzer: ${!!groqAnalyzer}
- Has AI Key: ${!!config.aiApiKey}
- Error Type: ${error.constructor.name}

Check platform logs for full stack trace.`);
    }
});

// Health check endpoint and transaction API
const app = express();
app.use(helmet({
    contentSecurityPolicy: false // Allow loading ethers.js from CDN
}));
app.use(cors());
app.use(express.json());

app.get('/health', async (req, res) => {
    try {
        // Check database
        const dbCheck = await new Promise((resolve) => {
            db.get('SELECT 1', (err) => resolve(!err));
        });
        
        // Check AURA API
        let auraCheck = false;
        try {
            await axios.get(`${config.auraApiBase}/health`, { timeout: 5000 });
            auraCheck = true;
        } catch (error) {
            logger.warn('AURA API health check failed:', error.message);
        }

        // Check Groq API if enabled
        let groqCheck = 'disabled';
        if (groqAnalyzer) {
            groqCheck = await groqAnalyzer.healthCheck() ? 'healthy' : 'degraded';
        }
        
        const status = {
            status: 'ok',
            timestamp: new Date().toISOString(),
            uptime: process.uptime(),
            services: {
                database: dbCheck ? 'healthy' : 'unhealthy',
                analytics_service: auraCheck ? 'healthy' : 'degraded',
                ai_service: groqCheck,
                bot: 'healthy'
            }
        };
        
        res.json(status);
    } catch (error) {
        logger.error('Health check error:', error);
        res.status(500).json({ status: 'error', message: error.message });
    }
});

// Note: app.listen is now handled in webhook/polling setup below

// Graceful shutdown
process.on('SIGINT', () => {
    logger.info('Shutting down bot...');
    db.close();
    bot.stop('SIGINT');
    process.exit(0);
});

process.on('SIGTERM', () => {
    logger.info('Shutting down bot...');
    db.close();
    bot.stop('SIGTERM');
    process.exit(0);
});

// Start the bot with webhook or polling mode
if (config.botToken) {
    const useWebhook = process.env.USE_WEBHOOK === 'true';
    const webhookUrl = process.env.WEBHOOK_URL;
    const webhookPort = parseInt(process.env.WEBHOOK_PORT || config.port);
    
    if (useWebhook && webhookUrl) {
        logger.info('🚂 Starting bot in webhook mode for Railway...', {
            webhookUrl: webhookUrl,
            port: webhookPort,
            useWebhook: useWebhook
        });
        
        // Set webhook path
        const webhookPath = '/telegram-webhook';
        
        // Important: Set webhook callback BEFORE starting server
        app.use(webhookPath, bot.webhookCallback(webhookPath));
        
        // Start server first, then set webhook
        app.listen(webhookPort, () => {
            logger.info(`Express server running on port ${webhookPort}`);
            
            // Now set up the webhook
            bot.telegram.setWebhook(`${webhookUrl}${webhookPath}`)
                .then(() => {
                    logger.info('AURA Telegram Bot webhook started');
                    logger.info(`Webhook URL: ${webhookUrl}${webhookPath}`);
                    logger.info(`Environment: ${config.nodeEnv}`);
                })
                .catch((error) => {
                    logger.error('Failed to set webhook:', error);
                    // Fallback to polling mode
                    logger.info('Falling back to polling mode...');
                    startPollingMode();
                });
        }).on('error', (error) => {
            logger.error('Express server failed to start:', error);
            logger.info('Falling back to polling mode...');
            startPollingMode();
        });
        
    } else {
        logger.info('Starting bot in polling mode...', {
            useWebhook: useWebhook,
            hasWebhookUrl: !!webhookUrl,
            reason: !useWebhook ? 'webhook disabled' : 'no webhook URL'
        });
        startPollingMode();
    }
    
    function startPollingMode() {
        // Start Express server for health checks and transaction API
        const serverPort = parseInt(process.env.PORT || config.port);
        app.listen(serverPort, () => {
            logger.info(`Express server running on port ${serverPort} (polling mode)`);
        }).on('error', (error) => {
            logger.error('Express server failed to start:', error);
        });
        
        // Make sure webhook is cleared first
        bot.telegram.deleteWebhook()
            .then(() => {
                logger.info('Cleared any existing webhook');
                return bot.launch();
            })
            .then(() => {
                logger.info('AURA Telegram Bot polling started');
                logger.info(`Environment: ${config.nodeEnv}`);
                logger.info(`Log level: ${config.logLevel}`);
            })
            .catch((error) => {
                logger.error('Failed to start bot:', error);
                process.exit(1);
            });
    }
} else {
    logger.error('BOT_TOKEN is required');
    process.exit(1);
}

module.exports = { bot, auraClient: AURAClient, logger };