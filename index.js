const { console } = require('console');
const {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  makeInMemoryStore,
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion,
} = require('baileys');
const { default: axios } = require('axios');
const cron = require('node-cron');
const { Boom } = require('@hapi/boom');
const simpleGit = require('simple-git');
const git = simpleGit();
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const {
  serialize,
  commands,
  whatsappAutomation,
  callAutomation,
  externalPlugins,
} = require('./lib');
const config = require('./config');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const express = require('express');
const http = require('http');
const app = express();
const PORT = process.env.PORT || 8000;
const NodeCache = require('node-cache');
const msgRetryCounterCache = new NodeCache({
  stdTTL: 3600,
  checkperiod: 600,
  useClones: false,
  deleteOnExpire: true,
  maxKeys: 500,
});
const logger = pino({ level: 'silent' });

(async function Sparky() {
  try {
    // 1. कोणत्या प्लॅटफॉर्मवर (Render, Heroku, Railway, VPS इ.) चालत आहे ते ओळखणे
    let platform = process.env.AWS_REGION?.includes('AWS')
      ? 'AWS'
      : process.env.PITCHER_API_BASE_URL?.includes('codesandbox')
      ? 'CODESANDBOX'
      : process.env.REPLIT_USER
      ? 'REPLIT'
      : process.env.SPACE_ID
      ? 'HUGGINGFACE'
      : process.env.TERMUX_VERSION
      ? 'TERMUX'
      : process.env.DYNO
      ? 'HEROKU'
      : process.env.KOYEB_APP_ID
      ? 'KOYEB'
      : process.env.GITHUB_SERVER_URL
      ? 'GITHUB'
      : process.env.RENDER
      ? 'RENDER'
      : process.env.RAILWAY_SERVICE_NAME
      ? 'RAILWAY'
      : process.env.LINUX
      ? 'LINUX'
      : process.env.DIGITALOCEAN_APP_NAME
      ? 'DIGITALOCEAN'
      : process.env.AZURE
      ? 'AZURE'
      : process.env.AZURE_HTTP_FUNCTIONS
      ? 'AZURE_HTTP_FUNCTIONS'
      : process.env.FLY_IO
      ? 'FLY_IO'
      : process.env.CF_PAGES
      ? 'CLOUDFLARE'
      : process.env.PWD
      ? 'VERCEL'
      : 'VPS';

    // Render किंवा AWS वर असेल तर Express सर्व्हर सुरू करणे आणि दर 10 मिनिटांनी स्वतःला ping करणे (sleep होऊ नये म्हणून)
    if (platform === 'AWS' || platform === 'RENDER') {
      let deployedUrl = '';
      app.get('/', function (req, res) {
        if (!deployedUrl) {
          deployedUrl = req.protocol + '://' + req.get('host');
          console.log('Detected Deployed URL:', deployedUrl);
        }
        res.send({ status: 'Active', deployedUrl });
      });
      console.log('web Starting...');

      async function pingSelf() {
        if (!deployedUrl) {
          console.log('Deployed URL is not yet set.');
          return;
        }
        try {
          const response = await axios.get(deployedUrl);
          console.log(
            'Successfully visited ' + deployedUrl + ' - Status code: ' + response.status
          );
        } catch (err) {
          console.error('Error visiting ' + deployedUrl + ':', err);
        }
      }

      const server = http.createServer(app);
      server.listen(PORT, () => {
        console.log('Connected to Server --', PORT);
        cron.schedule('*/10 * * * * *', pingSelf);
      });
    }

    console.log('Running on platform:', platform);

    // 2. सेशन फोल्डर तयार करणे आणि GitHub Gist वरून सेशन फाइल्स डाउनलोड करणे
    if (!fs.existsSync('./lib/session')) {
      fs.mkdirSync('./lib/session', { recursive: true });
    }

    try {
      try {
        if (!config.SESSION_ID) throw new Error('Session ID missing');
        const gistId = config.SESSION_ID.split(':')[1];
        const res = await axios.get(
          `https://gist.github.com/ESWIN-SPERKY/${gistId}/raw`
        );
        Object.keys(res.data).forEach((fileName) => {
          fs.writeFileSync('./lib/session/' + fileName, res.data[fileName], 'utf8');
        });
        console.log('Session connected and session files saved.');
        console.log('session created successfully');
      } catch (err) {
        console.error('Error:', err.message);
      }

      // 3. WhatsApp Socket (Baileys) कनेक्ट करणे
      const { state, saveCreds } = await useMultiFileAuthState('./lib/session');
      const { version } = await fetchLatestBaileysVersion();

      const sock = makeWASocket({
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        downloadHistory: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        printQRInTerminal: false,
        version,
        logger,
        getMessage: false,
        cachedGroupMetadata: async (jid) => msgRetryCounterCache.get(jid),
      });

      const ownerJid =
        (config.SUDO !== ''
          ? config.SUDO.split(',')[0]
          : sock.user.id.split(':')[0]) + '@s.whatsapp.net';

      // 4. GitHub वर नवीन अपडेट्स आहेत का ते दर 1 मिनिटाने तपासणे
      const updateChecker = setInterval(async () => {
        await git.fetch();
        const updates = await git.log(['main..origin/main']);
        let updateMsg = '*_New updates available for X-BOT-MD_*\n\n';
        updates.all.forEach((commit, idx) => {
          updateMsg += '```' + (idx + 1 + '. ' + commit.message + '\n') + '```';
        });
        if (updates.total > 0) {
          await sock.sendMessage(ownerJid, {
            text:
              updateMsg +
              ("\n_Type '" +
                (config.HANDLERS === 'false' ? '' : config.HANDLERS) +
                "update now' to update the bot._"),
          });
          clearInterval(updateChecker);
        }
      }, 60000);

      // 5. डेटाबेस सिंक करणे
      try {
        await config.DATABASE.sync;
        console.log('Database synced.');
      } catch (err) {
        console.error('Error while syncing database:', err);
      }

      // 6. बाह्य प्लगइन्स (External Plugins) इन्स्टॉल आणि लोड करणे
      async function loadExternalPlugins() {
        try {
          const plugins = await externalPlugins.findAll();
          plugins.map(async (plugin) => {
            const pluginPath = './plugins/' + plugin.dataValues.name + '.js';
            if (!fs.existsSync(pluginPath)) {
              const res = await axios.get(plugin.dataValues.url);
              if (res.status == 200) {
                console.log('Installing external plugins...');
                fs.writeFileSync(pluginPath, res.data);
                require(pluginPath);
                console.log('External plugins loaded successfully.');
              }
            }
          });
        } catch (err) {
          console.log(err);
        }
      }

      // 7. कनेक्शन स्टेटस हाताळणे (Connecting / Open / Close)
      sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
        if (connection === 'connecting') {
          console.log('Connecting...');
        } else if (connection === 'open') {
          await loadExternalPlugins();
          console.log('Connected.');

          // ठराविक WhatsApp चॅनेल फॉलो करण्याचा प्रयत्न
          try {
            const channelJid = 'I6lxNWSNneILUeqRqCa36S';
            await sock.groupAcceptInvite(channelJid);
          } catch (err) {
            console.error(
              '❌ Error while joining group or following channel:',
              err.message
            );
          }

          // स्थानिक प्लगइन्स लोड करणे
          fs.readdirSync('./plugins')
            .filter((file) => path.extname(file) === '.js')
            .forEach((file) => require('./plugins/' + file));

          // स्टार्टअप स्टेटस मेसेज तयार करणे
          const startMsg =
            '*X BOT MD STARTED!*\n\n_Mode: ' +
            config.WORK_TYPE +
            '_\n_Prefix: ' +
            config.HANDLERS +
            '_\n_Version: ' +
            config.VERSION +
            '_\n_Menu Type: ' +
            config.MENU_TYPE +
            '_\n_Language: ' +
            config.LANGUAGE +
            '_\n\n*Extra Configurations*\n\n```Always online: ' +
            (config.ALWAYS_ONLINE ? '✅' : '❌') +
            '\nAuto status view: ' +
            (config.AUTO_STATUS_VIEW ? '✅' : '❌') +
            '\nAuto reject calls: ' +
            (config.REJECT_CALLS ? '✅' : '❌') +
            '\nAuto read messages: ' +
            (config.READ_MESSAGES ? '✅' : '❌') +
            '\nAuto call blocker: ' +
            (config.CALL_BLOCK ? '✅' : '❌') +
            '\nAuto status save: ' +
            (config.SAVE_STATUS ? '✅' : '❌') +
            '\nAuto status reaction: ' +
            (config.STATUS_REACTION ? '✅' : '❌') +
            '\nAuto status reply: ' +
            (config.STATUS_REPLY ? '✅' : '❌') +
            '\nPM Blocker: ' +
            (config.PM_BLOCK ? '✅' : '❌') +
            '\nLogs: ' +
            (config.LOGS ? '✅' : '❌') +
            '\nPM Disabler: ' +
            (config.DISABLE_PM ? '✅' : '❌') +
            '```';

          const targetJid =
            (config.SUDO !== ''
              ? config.SUDO.split(',')[0]
              : sock.user.id.split(':')[0]) + '@s.whatsapp.net';

          if (config.START_MSG) {
            return await sock.sendMessage(
              targetJid,
              {
                text: startMsg,
                contextInfo: {
                  externalAdReply: {
                    title: 'X BOT MD UPDATES ',
                    body: 'Whatsapp Channel',
                    sourceUrl: 'https://whatsapp.com/channel/0029Va9ZOf36rsR1Ym7O2x00',
                    mediaUrl: 'https://whatsapp.com/channel/0029Va9ZOf36rsR1Ym7O2x00',
                    mediaType: 1,
                    showAdAttribution: false,
                    renderLargerThumbnail: true,
                    thumbnailUrl: 'https://i.imgur.com/Q2UNwXR.jpg',
                  },
                },
              },
              { quoted: false }
            );
          }
        } else if (connection === 'close') {
          const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
          if (statusCode === DisconnectReason.connectionReplaced) {
            console.log('Connection replaced. Logout current session first.');
            await sock.logout();
          } else {
            console.log('Reconnecting...');
            await sleep(3000);
            Sparky();
          }
        }
      });

      // 8. येणारे मेसेज आणि कमांड्स चालवणे
      sock.ev.on('messages.upsert', async (chatUpdate) => {
        let m;
        try {
          m = await serialize(
            JSON.parse(JSON.stringify(chatUpdate.messages[0])),
            sock
          );
        } catch (err) {
          console.error('Error serializing message:', err);
          return;
        }

        await whatsappAutomation(sock, m, chatUpdate);
        if (config.DISABLE_PM && !m.isGroup) return;

        commands.forEach(async (cmd) => {
          if (cmd.sudo && !m.fromMe) return;
          let cmdName = m.body
            ? m.text[0].toLowerCase() + m.text.slice(1).trim()
            : '';
          let args;
          try {
            if (cmd.on) {
              cmd.on({ m, args: m.text, client: sock });
            } else if (cmd.name && cmd.name.test(cmdName)) {
              args = m.text.replace(cmd.name, '$1').trim();
              cmd.function({ m, args, client: sock });
            }
          } catch (err) {
            console.log(err);
          }
        });
      });

      // 9. क्रेडेन्शिअल्स सेव्ह करणे आणि इनकमिंग कॉल्स हाताळणे
      sock.ev.on('creds.update', saveCreds);
      sock.ev.on('call', async (calls) => {
        for (let call of calls) {
          await callAutomation(sock, call);
        }
      });
    } catch (err) {
      console.error('Error:', err.message);
      await sleep(3000);
      Sparky();
    }
  } catch (err) {
    console.error('Error:', err.message);
    await sleep(3000);
    Sparky();
  }
})();
