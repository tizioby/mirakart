# Server di Mira Kart Online

Un solo file (`server.js`), nessuna libreria da installare. Serve solo Node.js 18 o più nuovo.
Tiene le stanze, sincronizza la partenza e passa la posizione dei kart tra i giocatori. Non calcola la fisica.

## Provarlo sul PC
    node server.js
(ascolta sulla porta 8080; per provare da soli: `MIN_PLAYERS=1 node server.js`)

## Metterlo online con Render (gratis)
1. Su https://render.com crea un account e collega GitHub.
2. **New → Blueprint** e scegli il repository `mirakart` (c'è già il file `render.yaml`).
   In alternativa **New → Web Service**: Root Directory `server`, Build Command `npm install`, Start Command `node server.js`.
3. Quando è pronto, Render mostra l'indirizzo, tipo `https://mirakart-online.onrender.com`.
4. Nel gioco il server predefinito è `wss://mirakart-online.onrender.com`. Se il tuo indirizzo è diverso,
   dal gioco: ONLINE → CAMBIA SERVER e scrivi il tuo (con `wss://` davanti).

Nota: il piano gratuito si "addormenta" dopo 15 minuti senza giocatori. La prima connessione dopo una pausa può
richiedere circa un minuto (il gioco mostra "Sveglio il server...").

## Regole
- Stanze da 2 a 6 giocatori, codice di 4 lettere.
- Il capo della stanza sceglie mappa (Mira o Seregno), pista e giri.
- Niente bot: in gara ci sono solo i giocatori della stanza.
- Il server rifiuta le versioni del gioco troppo vecchie (`MIN_VERSION` in `server.js`).
