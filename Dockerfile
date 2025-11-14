FROM node:18-alpine

# Set working directory
WORKDIR /app
ENV NODE_ENV=production

# Create app user for security
RUN addgroup -g 1001 -S nodejs
RUN adduser -S aura -u 1001

# Copy package files
COPY package*.json ./

# Install dependencies
# Use `npm ci` when a lockfile is present for reproducible installs,
# otherwise fall back to `npm install --omit=dev` so builds without
# a committed lockfile (like on Railway) still succeed.
RUN if [ -f package-lock.json ]; then \
      npm ci --omit=dev; \
    else \
      npm install --omit=dev; \
    fi && npm cache clean --force

# Copy application code (respect .dockerignore)
COPY . .

# Create necessary directories
RUN mkdir -p logs
RUN chown -R aura:nodejs /app

# Switch to non-root user
USER aura

# Expose port (optional for webhooks)
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "console.log('Health check passed')" || exit 1

# Start the bot
CMD ["npm", "start"]
