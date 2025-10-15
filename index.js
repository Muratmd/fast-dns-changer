#!/usr/bin/env node
import chalk from 'chalk';
import inquirer from 'inquirer';
import ora from 'ora';
import { exec } from 'child_process';
import fs from 'fs/promises';
import util from 'util';
import dns from 'dns';
import path from 'path';
import { fileURLToPath } from 'url';

// ES Modules için __dirname karşılığı
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// exec fonksiyonunu promise tabanlı hale getirelim
const execPromise = util.promisify(exec);

// --- DİL YÖNETİCİSİ ---
const languageManager = {
    translations: {},
    async load() {
        let lang = 'en'; // Varsayılan dil
        try {
            const locale = Intl.DateTimeFormat().resolvedOptions().locale;
            if (locale.startsWith('tr')) {
                lang = 'tr';
            }
        } catch (e) { /* Hata olursa ingilizce devam et */ }

        const langFilePath = path.join(__dirname, 'locales', `${lang}.json`);
        const fileContent = await fs.readFile(langFilePath, 'utf-8');
        this.translations = JSON.parse(fileContent);
    },
    t(key, replacements = {}) {
        let translation = this.translations[key] || key;
        for (const placeholder in replacements) {
            translation = translation.replace(`{${placeholder}}`, replacements[placeholder]);
        }
        return translation;
    }
};

// --- ANA FONKSİYON ---
async function main() {
    await languageManager.load();
    const t = languageManager.t.bind(languageManager);

    console.log(chalk.bold.cyan(t('welcome')));

    const serversPath = path.join(__dirname, 'dns-servers.json');
    const servers = JSON.parse(await fs.readFile(serversPath, 'utf-8'));
    console.log(chalk.green(t('serversFound', { count: servers.length })));

    const results = await runPerformanceTests(servers, t);
    displayResults(results, t);

    const selectedServerName = await promptUserForSelection(results, t);
    if (!selectedServerName) {
        console.log(chalk.yellow(t('operationCancelled')));
        return;
    }

    const selectedServer = servers.find(s => s.name === selectedServerName);
    await setDns(selectedServer, t);
}

// --- YARDIMCI FONKSİYONLAR ---

async function checkAdminPrivileges(t) {
    try {
        await execPromise('net session');
    } catch (error) {
        throw new Error(t('adminRequired'));
    }
}

async function getActiveInterfaceName(t) {
    const { stdout } = await execPromise('netsh interface show interface');
    const lines = stdout.split('\r\n');
    for (let i = 3; i < lines.length; i++) {
        const parts = lines[i].trim().split(/\s{2,}/);
        if (parts.length === 4 && parts[0] === 'Enabled' && parts[1] === 'Connected') {
            return parts[3];
        }
    }
    throw new Error(t('interfaceNotFound'));
}

async function clearDnsSettings(interfaceName) {
    await execPromise(`netsh interface ipv4 set dnsservers name="${interfaceName}" source=dhcp`);
    try {
        await execPromise(`netsh interface ipv6 set dnsservers name="${interfaceName}" source=dhcp`);
    } catch (e) { /* no-op */ }
}

async function setDns(server, t) {
    const spinner = ora(t('testingServers')).start();
    try {
        await checkAdminPrivileges(t);

        spinner.text = t('testingServer');
        const interfaceName = await getActiveInterfaceName(t);
        spinner.info(t('interfaceFound', { interfaceName }));

        spinner.text = t('clearingDns');
        await clearDnsSettings(interfaceName);

        if (server.ipv4 && server.ipv4.length > 0) {
            spinner.text = t('settingIpv4', { ip: server.ipv4[0] });
            await execPromise(`netsh interface ipv4 set dnsservers name="${interfaceName}" static ${server.ipv4[0]} primary`);
            if (server.ipv4[1]) {
                await execPromise(`netsh interface ipv4 add dnsserver name="${interfaceName}" ${server.ipv4[1]} index=2`);
            }
        }

        if (server.ipv6 && server.ipv6.length > 0) {
            spinner.text = t('settingIpv6', { ip: server.ipv6[0] });
            await execPromise(`netsh interface ipv6 set dnsservers name="${interfaceName}" static ${server.ipv6[0]} primary`);
            if (server.ipv6[1]) {
                await execPromise(`netsh interface ipv6 add dnsserver name="${interfaceName}" ${server.ipv6[1]} index=2`);
            }
        }

        spinner.text = t('flushingDns');
        await execPromise('ipconfig /flushdns');

        spinner.succeed(chalk.bold.green(t('dnsSetSuccess', { serverName: server.name })));

    } catch (error) {
        spinner.fail(chalk.red(error.message));
        process.exit(1);
    }
}

async function testDnsServer(serverIp) {
    const resolver = new dns.promises.Resolver({ timeout: 2000 });
    resolver.setServers([serverIp]);
    const startTime = Date.now();
    try {
        await resolver.resolve4('google.com');
        const endTime = Date.now();
        return endTime - startTime;
    } catch (error) {
        return Infinity;
    }
}

async function runPerformanceTests(servers, t) {
    const results = [];
    const spinner = ora(t('testingServers')).start();

    for (const server of servers) {
        if (server.ipv4 && server.ipv4.length > 0) {
            spinner.text = t('testingServer', { serverName: chalk.yellow(server.name) });
            const latency = await testDnsServer(server.ipv4[0]);
            results.push({ name: server.name, latency });
        }
    }

    spinner.succeed(t('testsCompleted'));
    results.sort((a, b) => a.latency - b.latency);
    return results;
}

function displayResults(results, t) {
    console.log(chalk.bold.underline.blue(`\n${t('resultsTitle')}\n`));
    results.forEach((result, index) => {
        let latencyText = result.latency === Infinity ? chalk.red(t('testFailed')) : chalk.green(`${result.latency} ms`);
        const rank = `${index + 1}.`.padEnd(3);
        const name = chalk.cyan(result.name.padEnd(35));
        console.log(`${rank} ${name} -> ${latencyText}`);
    });
}

async function promptUserForSelection(results, t) {
    const choices = results.map((result, index) => {
        const latency = result.latency === Infinity ? 'N/A' : `${result.latency} ms`;
        return {
            name: `${(index + 1) + '.'} ${result.name.padEnd(35)} ${chalk.yellow(latency)}`,
            value: result.name
        };
    });

    choices.push(new inquirer.Separator());
    choices.push({ name: t('cancel'), value: null });

    const { selected } = await inquirer.prompt([{
        type: 'list',
        name: 'selected',
        message: t('promptMessage'),
        choices: choices
    }]);

    return selected;
}

main().catch(err => {
    // Dil yöneticisi yüklenememiş olabileceğinden, burada t() kullanmıyoruz.
    console.error(chalk.red(`\n❌ An error occurred: ${err.message}`));
    process.exit(1);
});