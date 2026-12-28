FROM node:18-alpine

RUN apk add --no-cache tzdata

WORKDIR /app

# Copy dependency manifests
COPY package*.json ./

# Install dependencies (only production if preferred, but standard install is fine)
RUN npm install

# Copy application source code
COPY . .

# Expose backend port
EXPOSE 5000

# Start server
CMD ["npm", "start"]
