FROM node:20-alpine

WORKDIR /app
COPY index.ts lib.ts modbus.ts appBridge.ts readAhead.ts dashboard.ts telemetry.ts faultMapping.ts errorCodes.ts sign.ts types.d.ts package.json package-lock.json ./
COPY web ./web
RUN npm install
CMD ["npm", "run", "start"]