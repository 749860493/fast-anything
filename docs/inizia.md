# Fast Anything V3 sul tuo PC

Installa con npm. Servono Node 24.14 o più recente e Git.

```powershell
npm i -g @el4cteo/fast-anything
fast-anything doctor
```

Se arrivi dalla versione 1, leggi prima [cosa cambia](migrating-from-v1.md): i comandi sono diversi.

Gli esempi qui sotto partono dalla cartella dei sorgenti della V3 e usano `.\fast-anything.cmd`. Con l'installazione da npm scrivi `fast-anything` al suo posto.

```powershell
.\fast-anything.cmd --cwd examples\ts-invoices
```

Con le frecce scegli **Try a speedup** per misurare e provare una modifica nella copia, oppure **Profile a workload** per localizzare il costo. Il menu mostra i comandi che verranno eseguiti. Per una prova su due file TypeScript senza dipendenze esterne puoi usare direttamente questi comandi.

```powershell
.\fast-anything.cmd go --bundle --cwd examples\ts-invoices
.\fast-anything.cmd status --details --cwd examples\ts-invoices
.\fast-anything.cmd diff --cwd examples\ts-invoices
.\fast-anything.cmd report --cwd examples\ts-invoices
```

Per un progetto con più pacchetti, dalla cartella V3, sostituisci il percorso e il nome del pacchetto con i tuoi.

```powershell
.\fast-anything.cmd inspect --cwd C:\progetti\app
.\fast-anything.cmd go --cwd C:\progetti\app --native --script bench --workspace apps/report
.\fast-anything.cmd mcp --config toml --cwd C:\progetti\app
```

`inspect` legge gli script senza eseguirli. `--native` mantiene il linguaggio originale. `--port` confronta le altre possibilità. Con `--bundle` la CLI prova fino a tre modifiche compatibili insieme. Puoi scegliere le funzioni a mano con `--focus file.ts::funzione --also altro.ts::altra`. Per gli agenti, `--compact` restituisce JSON ridotto, `--json` espone i dettagli e `mcp --config` stampa la configurazione da usare nel client.

Il [confronto su 12 repository](repositories.md) riporta i risultati di 108 scansioni Windows. Le scansioni rapide e complete della V3 hanno individuato una funzione del progetto in tutti i casi. La V1 ha impiegato meno tempo. I [benchmark delle modifiche](benchmarks.md) misurano invece quanto cambia la durata del programma.

## Capire il collo di bottiglia

Per una prima analisi di un progetto TypeScript, JavaScript o Python usa `scan --quick`. Esegue il comando di riferimento e la profilazione. La scansione completa indicizza più file e misura anche quante volte le funzioni ricevono gli stessi argomenti.

```powershell
.\fast-anything.cmd scan --quick --cwd C:\progetti\app -- node --import tsx src\report.ts
.\fast-anything.cmd context --details --cwd C:\progetti\app
.\fast-anything.cmd plan --native --cwd C:\progetti\app
```

`context` legge la sessione salvata. Mostra chi ha chiamato la funzione, le dipendenze trovate nel sorgente, cosa provare e quali comportamenti controllare. Dal menu scegli **Explore the bottleneck**. Per gli agenti lo stesso comando si chiama `fast_context`.

Un risultato **Verified** indica che la patch ha superato i controlli previsti per quella prova. Prima di applicarla leggi `diff`. intervallo’intervallo al 95% e il rumore con `--details`. Se la macchina era occupata, ripeti la verifica mantenendo le stesse soglie. Il [report su Zod](benchmark-typescript.html) contiene anche una misura scartata per rumore.

Per provare la console interattiva sull’esempio Python usa

```powershell
.\fast-anything.cmd --cwd examples\python
```

Per confrontare un algoritmo Python e due port compilati sullo stesso calcolo usa

```powershell
.\fast-anything.cmd go --auto --cwd examples\kernel
.\fast-anything.cmd report --cwd examples\kernel
.\fast-anything.cmd diff --cwd examples\kernel
```

Apri il file HTML indicato da `report`. Nel grafico puoi selezionare una chiamata per esplorare le funzioni che ha richiamato.

Per lavorare su un altro progetto sostituisci il percorso e il comando di esempio con quelli del tuo progetto.

```powershell
.\fast-anything.cmd scan --cwd C:\progetti\app -- python main.py
.\fast-anything.cmd plan --cwd C:\progetti\app --port
.\fast-anything.cmd prepare --cwd C:\progetti\app --native
```

`prepare` crea una copia dedicata. Lì puoi modificare la funzione a mano o con il tuo agente. Usa `verify` per verificare la modifica, `diff` per leggerla, `apply` per applicare il vincitore e `undo` per annullarlo. Specifica lo stesso `--cwd` per tutti i comandi e `--session ID` per riprendere una sessione precedente.

Se il programma stampa anche i tempi, puoi escludere solo quelle righe aggiungendo `ignore_lines = ['^elapsed=[0-9]+ ms$']` alla sezione `[[workload]]` di `fast.toml`. Tieni visibile il risultato da confrontare. Se l'output cambia durante la profilazione, la CLI lo segnala e scarta i conteggi delle chiamate.

I test eseguono davvero il tuo programma. Usa dati di prova ed evita servizi di produzione. Le registrazioni locali possono contenere dati sensibili. Usa `languages` per vedere i livelli di supporto. Per qualsiasi stack puoi misurare il comando completo con `--whole` e scegliere il file con `--focus`. I profiler specifici localizzano le funzioni lente in 15 linguaggi. Il replay delle singole chiamate è disponibile in Python, JavaScript e TypeScript. Per gli altri linguaggi la verifica confronta i risultati osservabili del programma. Vedi la [guida ai linguaggi](languages.md).

Sul PC di sviluppo puoi usare anche `fast-anything-llvm.cmd scan --cwd examples\cpp -- clang++ -O2 main.cpp` per scegliere il compilatore C++ portatile nella cartella di test. Il comando usa questo compilatore solo nel processo corrente. La distribuzione npm non include il compilatore.
