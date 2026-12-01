'use strict';
'require fs';
'require form';
'require view';
'require poll';
'require rpc';
'require ui';
'require dnscrypt-forge-v13r9 as forge';

var CONFIG_FILE, INIT_SCRIPT, selectedInstance, allInstances = [], loadedConfig = '';
var originalFields = {};
var actionBusy = false;
var autostartEnabled = null;

function serviceAutostart(entries, service) {
	return entries.some(function(entry) {
		return entry.name.replace(/^S[0-9]+/, '') === service && /^S[0-9]+/.test(entry.name);
	});
}

function autostartLabel(enabled) {
	return enabled === null ? editorLabel('Unavailable', 'Недоступно') :
		editorLabel(enabled ? 'Enabled' : 'Disabled', enabled ? 'Включён' : 'Выключен');
}

var callInstanceLogs = rpc.declare({
	object: 'dnscrypt-forge', method: 'logs', params: ['service', 'instance', 'previous_pid'], expect: { '': {} }
});

var callResolvers=rpc.declare({object:'dnscrypt-forge-files',method:'resolvers',params:['config','all'],expect:{'':{}}});
function loadResolvers(all){return callResolvers(CONFIG_FILE,all).then(function(result){if(result.error)throw new Error(result.error);if(!Array.isArray(result.servers))throw new Error('Invalid resolver response');return result.servers;});}

function readInstanceOutput(previousPid) {
	return callInstanceLogs(selectedInstance.service, selectedInstance.instance, previousPid || 0).then(function(result) {
		if (result.error) throw new Error(result.error);
		var logFile = parseToml(loadedConfig).log_file;
		if (!logFile) return result;
		if (logFile.charAt(0) !== '/') logFile = CONFIG_FILE.replace(/[^/]+$/, '') + logFile;
		return fs.read(logFile).then(function(content) {
			result.log = content.slice(-65536);
			result.source = logFile;
			return result;
		}).catch(function() { return result; });
	});
}

function operationText(message) {
	var panel = document.getElementById('operation-output');
	if (panel) {
		panel.textContent = (panel.textContent + message + '\n').slice(-65536);
		panel.scrollTop = panel.scrollHeight;
	}
}

function setActionBusy(busy) {
	actionBusy = busy;
	var autostart = document.getElementById('service-autostart');
	if (autostart) autostart.disabled = busy || autostartEnabled === null;
	['btn_start', 'btn_stop', 'btn_restart', 'instance-selector'].forEach(function(id) {
		var el = document.getElementById(id);
		if (!el) return;
		el.disabled = busy || (id !== 'instance-selector' && selectedInstance.shared) ||
			(id === 'btn_start' && selectedInstance.running) || (id === 'btn_stop' && !selectedInstance.running);
	});
}

function checkedExec(path, args) {
	return fs.exec(path, args).then(function(result) {
		if (result.code !== 0) throw new Error(result.stderr || 'Command failed (' + result.code + ')');
		return result;
	});
}

function withServiceAction(operation) {
	if (selectedInstance.shared) return Promise.reject(new Error(i18n('This service controls multiple instances. Use SSH for service actions.')));
	if (actionBusy) return Promise.reject(new Error(i18n('An operation is already in progress.')));
	setActionBusy(true);
	return Promise.resolve().then(operation).finally(function() { setActionBusy(false); });
}

function control(action) {
	return withServiceAction(function() { return runServiceAction(action); });
}

function runServiceAction(action) {
	var panel = document.getElementById('operation-output');
	if (panel) panel.textContent = '';
	operationText(selectedInstance.service + ': ' + action);
	var previousPid = selectedInstance.pid, previousLog = '', newMessages = '', result;
	return readInstanceOutput(previousPid).then(function(data) {
		previousLog = data.log || '';
		previousPid = data.pid || previousPid;
	}).catch(function(error) {
		operationText(i18n('Log unavailable') + ': ' + error.message);
	}).then(function() {
		return checkedExec(INIT_SCRIPT, [action]);
	}).then(function(commandResult) {
		result = commandResult;
		if (result.stdout) operationText(result.stdout.trim());
		if (result.stderr) operationText(result.stderr.trim());
		operationText(i18n('Command completed. Waiting for service status and startup messages...'));
		var deadline = Date.now() + 20000;
		function monitor() {
			return readInstanceOutput(previousPid).then(function(data) {
				var delta = forge.logDelta(previousLog, data.log || '');
				previousLog = data.log || '';
				if (delta) { operationText(delta); newMessages += '\n' + delta; }
				selectedInstance.running = data.running;
				selectedInstance.pid = data.pid || null;
				var ready = /\bReady\b/i.test(newMessages) || /Server with the lowest initial latency:.*live servers:\s*[1-9]\d*/i.test(newMessages);
				if (action === 'stop' && !data.running) { operationText(i18n('Service stopped')); return result; }
				if (action !== 'stop' && data.running && ready) {
					operationText(i18n('DNSCrypt reports ready') + ' (PID ' + data.pid + ')'); return result;
				}
				if (Date.now() >= deadline) {
					if (!data.running && action !== 'stop') throw new Error(i18n('Service did not start. See the output above.'));
					if (data.running && action === 'stop') throw new Error(i18n('Service is still running.'));
					operationText(i18n('Process is running; readiness was not confirmed by the log.') + ' (PID ' + data.pid + ')');
					return result;
				}
				return new Promise(function(resolve) { setTimeout(resolve, 1000); }).then(monitor);
			});
		}
		return monitor();
	}).catch(function(error) {
		operationText(i18n('Error') + ': ' + error.message);
		throw error;
	});
}

function writeConfig(content) {
	return fs.read(CONFIG_FILE).then(function(current) {
		if (current !== loadedConfig) throw new Error(i18n('Configuration changed externally. Reload this page before saving.'));
		return fileCall('write', CONFIG_FILE, content, current, true);
	}).then(function() {
		loadedConfig = content;
		selectedInstance.listenAddresses = forge.parseToml(content).listen_addresses;
		var cell = document.getElementById('instance-listen-' + selectedInstance.id);
		if (cell) cell.textContent = formatListenAddresses(selectedInstance.listenAddresses);
	});
}

function formatListenAddresses(addresses) {
	return Array.isArray(addresses) ? addresses.filter(function(address) {
		return typeof address === 'string';
	}).join(', ') || '—' : '—';
}

function snapshotFields(form) {
	var fields = {};
	form.querySelectorAll('[name]').forEach(function(el) {
		fields[el.name] = el.type === 'checkbox' ? el.checked : el.value;
	});
	return fields;
}

// Language from UCI - set during view load
var systemLang = null;

// Get current language - uses ONLY system language (cookie or UCI), no browser fallback
function getCurrentLang() {
	// First check if system language is available (set during load)
	if (systemLang === 'ru' || systemLang === 'en') {
		return systemLang;
	}
	
	var lang = 'en';
	
	// Check cookie (LuCI sets this when language changes)
	var cookies = document.cookie.split(';');
	for (var i = 0; i < cookies.length; i++) {
		var cookie = cookies[i].trim();
		if (cookie.startsWith('luci_language=')) {
			lang = cookie.split('=')[1];
			break;
		}
	}
	
	// Try LuCI's built-in function
	if (!lang || lang === 'en') {
		if (typeof L !== 'undefined' && L.getLanguage) {
			lang = L.getLanguage();
		}
	}
	
	// Check URL parameter
	if (!lang || lang === 'en') {
		var match = window.location.search.match(/lang=([^&]+)/);
		if (match && match[1]) {
			lang = match[1];
		}
	}
	
	// Normalize language code - ONLY allow en or ru, no browser fallback
	if (lang !== 'ru') {
		lang = 'en';
	}
	
	return lang;
}

function getSystemLanguage() {
	return new Promise(function(resolve) {
		// Try UCI RPC first
		var callUCI = rpc.declare({
			object: 'uci',
			method: 'get',
			params: ['config', 'section', 'option']
		});
		
		callUCI('luci', 'main', 'lang').then(function(val) {
			// Handle both string and object responses {value: "ru"}
			var langValue = null;
			if (typeof val === 'string') {
				langValue = val;
			} else if (val && typeof val === 'object' && val.value) {
				langValue = val.value;
			}
			
			// If language is "auto", use browser language
			if (langValue === 'auto') {
				if (navigator.language) {
					var browserLang = navigator.language.toLowerCase();
					if (browserLang.startsWith('ru')) {
						langValue = 'ru';
					} else {
						langValue = 'en';
					}
				} else {
					langValue = 'en';
				}
			}
			
			// Only support en and ru - fallback to English for other languages
			if (langValue === 'ru' || langValue === 'en') {
				systemLang = langValue;
			} else {
				// For any other language (de, fr, zh, etc.), fall back to English
				systemLang = 'en';
			}
			resolve(langValue);
		}).catch(function() {
			// If RPC fails, try to read the config file directly
			fs.read('/etc/config/luci').then(function(content) {
				if (content) {
					var match = content.match(/option lang '(\w+)'/);
					var langValue = match ? match[1] : null;
					
					// If language is "auto", use browser language
					if (langValue === 'auto') {
						if (navigator.language) {
							var browserLang = navigator.language.toLowerCase();
							if (browserLang.startsWith('ru')) {
								langValue = 'ru';
							} else {
								langValue = 'en';
							}
						} else {
							langValue = 'en';
						}
					}
					
					if (langValue === 'ru' || langValue === 'en') {
						systemLang = langValue;
						resolve(langValue);
					} else {
						resolve(null);
					}
				} else {
					resolve(null);
				}
			}).catch(function() {
				resolve(null);
			});
		});
	});
}

// Async function to get language including UCI
function getCurrentLangAsync() {
	var lang = getCurrentLang();
	
	// Try to get from UCI as well
	getLangFromUCI().then(function(uciLang) {
		if (uciLang && (uciLang === 'ru' || uciLang === 'en')) {
			cachedLang = uciLang;
		}
	});
	
	return lang;
}

// Translations - English base
var translations = {
	'DNSCrypt-Proxy 2': 'DNSCrypt-Proxy 2',
	'Status': 'Status',
	'RUNNING': 'RUNNING',
	'NOT RUNNING': 'NOT RUNNING',
	'Service Status': 'Service Status',
	'Start': 'Start',
	'Stop': 'Stop',
	'Restart': 'Restart',
	'Save & Apply': 'Save & Apply',
	'Service started': 'Service started',
	'Service stopped': 'Service stopped',
	'Configuration reloaded': 'Configuration reloaded',
	'Configuration saved. Restart service to apply changes.': 'Configuration saved. Restart service to apply changes.',
	'Configuration saved and service restarted': 'Configuration saved and service restarted',
	'Error': 'Error',
	'General': 'General',
	'Servers': 'Servers',
	'Connection': 'Connection',
	'Network': 'Network',
	'Load Balancing': 'Load Balancing',
	'Caching': 'Caching',
	'Filters': 'Filters',
	'Certificates': 'Certificates',
	'Logging': 'Logging',
	'Listen Addresses': 'Listen Addresses',
	'List of local addresses and ports to listen on': 'List of local addresses and ports to listen on',
	'Max Clients': 'Max Clients',
	'Maximum number of concurrent client connections': 'Maximum number of concurrent client connections',
	'User Name': 'User Name',
	'Change user after socket creation': 'Change user after socket creation',
	'Server Names': 'Server Names',
	'List of specific servers (leave empty for all available)': 'List of specific servers (leave empty for all available)',
	'Disabled Servers': 'Disabled Servers',
	'Servers to avoid': 'Servers to avoid',
	'IPv4 Servers': 'IPv4 Servers',
	'Use servers with IPv4 support': 'Use servers with IPv4 support',
	'IPv6 Servers': 'IPv6 Servers',
	'Use servers with IPv6 support': 'Use servers with IPv6 support',
	'DNSCrypt Servers': 'DNSCrypt Servers',
	'Use servers with DNSCrypt protocol': 'Use servers with DNSCrypt protocol',
	'DoH Servers': 'DoH Servers',
	'Use servers with DNS-over-HTTPS': 'Use servers with DNS-over-HTTPS',
	'ODoH Servers': 'ODoH Servers',
	'Use servers with Oblivious DoH': 'Use servers with Oblivious DoH',
	'Require DNSSEC': 'Require DNSSEC',
	'Server must support DNSSEC': 'Server must support DNSSEC',
	'No Logging': 'No Logging',
	'Server must not log queries': 'Server must not log queries',
	'No Filtering': 'No Filtering',
	'Server must not use blocklists': 'Server must not use blocklists',
	'Force TCP': 'Force TCP',
	'Always use TCP to connect to servers': 'Always use TCP to connect to servers',
	'Enable HTTP/3': 'Enable HTTP/3',
	'Enable experimental HTTP/3 support': 'Enable experimental HTTP/3 support',
	'HTTP/3 Probe': 'HTTP/3 Probe',
	'Always try HTTP/3 first for DoH servers': 'Always try HTTP/3 first for DoH servers',
	'Timeout (ms)': 'Timeout (ms)',
	'Timeout for DNS query response in milliseconds': 'Timeout for DNS query response in milliseconds',
	'Keepalive (s)': 'Keepalive (s)',
	'Connection keepalive time in seconds': 'Connection keepalive time in seconds',
	'SOCKS Proxy': 'SOCKS Proxy',
	'SOCKS proxy URL. Example: socks5://dnscrypt:dnscrypt@127.0.0.1:9050 (default: off)': 'SOCKS proxy URL. Example: socks5://dnscrypt:dnscrypt@127.0.0.1:9050 (default: off)',
	'HTTP/HTTPS Proxy': 'HTTP/HTTPS Proxy',
	'HTTP/HTTPS proxy for DoH servers. Example: http://127.0.0.1:8888 (default: off)': 'HTTP/HTTPS proxy for DoH servers. Example: http://127.0.0.1:8888 (default: off)',
	'Blocked Query Response': 'Blocked Query Response',
	'Response to blocked queries: refused, hinfo, nxdomain, a:IP (default: off)': 'Response to blocked queries: refused, hinfo, nxdomain, a:IP (default: off)',
	'Bootstrap Resolvers': 'Bootstrap Resolvers',
	'Plain DNS resolvers to obtain server list': 'Plain DNS resolvers to obtain server list',
	'Ignore System DNS': 'Ignore System DNS',
	'Ignore system DNS configuration': 'Ignore system DNS configuration',
	'Network Probe Timeout (s)': 'Network Probe Timeout (s)',
	'Maximum network connectivity check timeout': 'Maximum network connectivity check timeout',
	'Network Probe Address': 'Network Probe Address',
	'Address for network connectivity check': 'Address for network connectivity check',
	'Offline Mode': 'Offline Mode',
	'Do not use remote encrypted servers': 'Do not use remote encrypted servers',
	'Load Balancing Strategy': 'Load Balancing Strategy',
	'Load balancing strategy: wp2 (default), p2, p3, p4, p5, ph, first, random': 'Load balancing strategy: wp2 (default), p2, p3, p4, p5, ph, first, random',
	'Load Estimator': 'Load Estimator',
	'Continuously estimate latency and adjust balancing': 'Continuously estimate latency and adjust balancing',
	'Hot Reload': 'Hot Reload',
	'Enable hot reload of configuration files': 'Enable hot reload of configuration files',
	'Enable DNS Cache': 'Enable DNS Cache',
	'Enable DNS cache to reduce latency': 'Enable DNS cache to reduce latency',
	'Cache Size': 'Cache Size',
	'DNS cache size (number of entries)': 'DNS cache size (number of entries)',
	'Min TTL (s)': 'Min TTL (s)',
	'Minimum TTL for cached entries': 'Minimum TTL for cached entries',
	'Max TTL (s)': 'Max TTL (s)',
	'Maximum TTL for cached entries': 'Maximum TTL for cached entries',
	'Min Negative Cache TTL (s)': 'Min Negative Cache TTL (s)',
	'Minimum TTL for negative entries': 'Minimum TTL for negative entries',
	'Max Negative Cache TTL (s)': 'Max Negative Cache TTL (s)',
	'Maximum TTL for negative entries': 'Maximum TTL for negative entries',
	'Block IPv6': 'Block IPv6',
	'Immediately respond with empty answer to IPv6 queries': 'Immediately respond with empty answer to IPv6 queries',
	'Block Unqualified': 'Block Unqualified',
	'Respond to A/AAAA queries for names without domain': 'Respond to A/AAAA queries for names without domain',
	'Block Undelegated': 'Block Undelegated',
	'Respond to queries for local zones': 'Respond to queries for local zones',
	'Reject TTL (s)': 'Reject TTL (s)',
	'TTL for synthetic responses when blocking': 'TTL for synthetic responses when blocking',
	'Certificate Refresh (min)': 'Certificate Refresh (min)',
	'Certificate reload delay in minutes': 'Certificate reload delay in minutes',
	'Ignore Certificate Timestamp': 'Ignore Certificate Timestamp',
	'Do not verify certificate expiration on first connect': 'Do not verify certificate expiration on first connect',
	'DNSCrypt Ephemeral Keys': 'DNSCrypt Ephemeral Keys',
	'Create unique key for each query': 'Create unique key for each query',
	'Disable TLS Sessions': 'Disable TLS Sessions',
	'Disable TLS session tickets': 'Disable TLS session tickets',
	'Log Level': 'Log Level',
	'Log level: 0 (verbose) - 6 (errors only)': 'Log level: 0 (verbose) - 6 (errors only)',
	'Log File': 'Log File',
	'Path to log file': 'Path to log file',
	'Latest Log Only': 'Latest Log Only',
	'Keep logs only from last run': 'Keep logs only from last run',
	'Use Syslog': 'Use Syslog',
	'Use system logger': 'Use system logger',
	'Max Log Size (MB)': 'Max Log Size (MB)',
	'Maximum log file size': 'Maximum log file size',
	'Max Log Age (days)': 'Max Log Age (days)',
	'How many days to keep log backups': 'How many days to keep log backups',
	'Max Backups': 'Max Backups',
	'Maximum number of log backups': 'Maximum number of log backups',
	'Enable Logging': 'Enable Logging',
	'Enable or disable logging (uncomment/comment logging lines)': 'Enable or disable logging (uncomment/comment logging lines)',
	'Configuration': 'Configuration',
	'View configuration file': 'View configuration file',
	'Refresh': 'Refresh',
	'Loading...': 'Loading...',
	'CURRENT SERVER': 'CURRENT SERVER',
	'SERVERS NOT DETERMINED': 'SERVERS NOT DETERMINED',
	'ERROR GETTING SERVERS': 'ERROR GETTING SERVERS',
	'Redirect DNS': 'Redirect DNS',
	'Method 1:': 'Method 1:',
	'Method 2: SSH Terminal': 'Method 2: SSH Terminal',
	'Copy': 'Copy',
	'Copied!': 'Copied!',
	'Enter listen address': 'Enter listen address',
	'Log Viewer': 'Log Viewer',
	'File:': 'File:',
	'Press "Refresh" to load logs': 'Press "Refresh" to load logs',
	'Save': 'Save',
	'Select Server': 'Select Server',
	'Available Servers': 'Available Servers',
	'Search servers...': 'Search servers...',
	'Protocol': 'Protocol',
	'Address': 'Address',
	'DNSSEC': 'DNSSEC',
	'No Logging': 'No Logging',
	'No Filter': 'No Filter',
	'Description': 'Description',
	'Select': 'Select',
	'Close': 'Close',
	'Loading servers...': 'Loading servers...',
	'Error loading servers': 'Error loading servers',
	'Add to list': 'Add to list',
	'Clear': 'Clear',
	'Search by name or address': 'Search by name or address'
};

// Russian translations override
var translations_ru = {
	'DNSCrypt-Proxy 2': 'DNSCrypt-Прокси 2',
	'Status': 'Статус',
	'RUNNING': 'РАБОТАЕТ',
	'NOT RUNNING': 'НЕ РАБОТАЕТ',
	'Service Status': 'Статус сервиса',
	'Start': 'Запустить',
	'Stop': 'Остановить',
	'Restart': 'Перезагрузить',
	'Save & Apply': 'Сохранить и применить',
	'Service started': 'Сервис запущен',
	'Service stopped': 'Сервис остановлен',
	'Configuration reloaded': 'Конфигурация перезагружена',
	"Instances": "Инстансы",
	"Instance": "Инстанс",
	"Settings and actions apply to the selected instance.": "Настройки и действия относятся к выбранному инстансу.",
	"Discard unsaved changes?": "Отменить несохранённые изменения?",
	"No DNSCrypt instances found.": "Инстансы DNSCrypt не найдены.",
	"Selected instance no longer exists.": "Выбранный инстанс больше не существует.",
	"Configuration changed externally. Reload this page before saving.": "Конфигурация изменена извне. Обновите страницу перед сохранением.",
	"This service controls multiple instances. Use SSH for service actions.": "Этот сервис управляет несколькими инстансами. Выполняйте действия с сервисом через SSH.",
	"Save raw edits with the Save button in the Configuration tab.": "Сохраните изменения текста кнопкой «Сохранить» на вкладке «Конфигурация».",
	"An operation is already in progress.": "Операция уже выполняется.",
	"Log unavailable": "Журнал недоступен",
	"Command completed. Waiting for service status and startup messages...": "Команда выполнена. Ожидание статуса сервиса и сообщений запуска…",
	"DNSCrypt reports ready": "DNSCrypt сообщил о готовности",
	"Service did not start. See the output above.": "Сервис не запустился. См. сообщения выше.",
	"Service is still running.": "Сервис продолжает работать.",
	"Process is running; readiness was not confirmed by the log.": "Процесс запущен; готовность по журналу не подтверждена.",
	"Operation output": "Вывод операции",
	"Startup messages and resolver latency appear here when reported by DNSCrypt.": "Здесь отображаются сообщения запуска, DNS-серверы и их задержки, если DNSCrypt сообщает эти данные.",
	"No operation has been performed yet.": "Операции ещё не выполнялись.",
	"Invalid number": "Недопустимое число",
	'Configuration saved. Restart service to apply changes.': 'Конфигурация сохранена. Перезапустите сервис для применения изменений.',
	'Configuration saved and service restarted': 'Конфигурация сохранена и сервис перезапущен',
	'Error': 'Ошибка',
	'General': 'Основные',
	'Servers': 'Серверы',
	'Connection': 'Подключение',
	'Network': 'Сеть',
	'Load Balancing': 'Балансировка',
	'Caching': 'Кэширование',
	'Filters': 'Фильтры',
	'Certificates': 'Сертификаты',
	'Logging': 'Логирование',
	'Listen Addresses': 'Адреса прослушивания',
	'List of local addresses and ports to listen on': 'Список локальных адресов и портов для прослушивания',
	'Max Clients': 'Макс. клиентов',
	'Maximum number of concurrent client connections': 'Максимальное количество одновременных подключений клиентов',
	'User Name': 'Имя пользователя',
	'Change user after socket creation': 'Сменить пользователя после создания сокетов',
	'Server Names': 'Имена серверов',
	'List of specific servers (leave empty for all available)': 'Список конкретных серверов (оставьте пустым для всех доступных)',
	'Disabled Servers': 'Отключённые серверы',
	'Servers to avoid': 'Серверы, которых следует избегать',
	'IPv4 Servers': 'IPv4 серверы',
	'Use servers with IPv4 support': 'Использовать серверы с поддержкой IPv4',
	'IPv6 Servers': 'IPv6 серверы',
	'Use servers with IPv6 support': 'Использовать серверы с поддержкой IPv6',
	'DNSCrypt Servers': 'DNSCrypt серверы',
	'Use servers with DNSCrypt protocol': 'Использовать серверы с протоколом DNSCrypt',
	'DoH Servers': 'DoH серверы',
	'Use servers with DNS-over-HTTPS': 'Использовать серверы с DNS-over-HTTPS',
	'ODoH Servers': 'ODoH серверы',
	'Use servers with Oblivious DoH': 'Использовать серверы с Oblivious DoH',
	'Require DNSSEC': 'Требовать DNSSEC',
	'Server must support DNSSEC': 'Сервер должен поддерживать DNSSEC',
	'No Logging': 'Без логирования',
	'Server must not log queries': 'Сервер не должен вести логи запросов',
	'No Filtering': 'Без фильтрации',
	'Server must not use blocklists': 'Сервер не должен использовать блоклист',
	'Force TCP': 'Принудительный TCP',
	'Always use TCP to connect to servers': 'Всегда использовать TCP для подключения к серверам',
	'Enable HTTP/3': 'Включить HTTP/3',
	'Enable experimental HTTP/3 support': 'Включить экспериментальную поддержку HTTP/3',
	'HTTP/3 Probe': 'Проба HTTP/3',
	'Always try HTTP/3 first for DoH servers': 'Всегда пробовать HTTP/3 первым для DoH серверов',
	'Timeout (ms)': 'Таймаут (мс)',
	'Timeout for DNS query response in milliseconds': 'Время ожидания ответа на DNS запрос в миллисекундах',
	'Keepalive (s)': 'Keepalive (с)',
	'Connection keepalive time in seconds': 'Время поддержания соединения в секундах',
	'SOCKS Proxy': 'SOCKS прокси',
	'SOCKS proxy URL. Example: socks5://dnscrypt:dnscrypt@127.0.0.1:9050 (default: off)': 'URL SOCKS прокси. Пример: socks5://dnscrypt:dnscrypt@127.0.0.1:9050 (по умолч.: выкл.)',
	'HTTP/HTTPS Proxy': 'HTTP/HTTPS прокси',
	'HTTP/HTTPS proxy for DoH servers. Example: http://127.0.0.1:8888 (default: off)': 'HTTP/HTTPS прокси для DoH серверов. Пример: http://127.0.0.1:8888 (по умолч.: выкл.)',
	'Blocked Query Response': 'Ответ на заблокированный запрос',
	'Response to blocked queries: refused, hinfo, nxdomain, a:IP (default: off)': 'Ответ на заблокированные запросы: refused, hinfo, nxdomain, a:IP (по умолч.: выкл.)',
	'Bootstrap Resolvers': 'Bootstrap резолверы',
	'Plain DNS resolvers to obtain server list': 'Обычные DNS резолверы для получения списка серверов',
	'Ignore System DNS': 'Игнорировать системный DNS',
	'Ignore system DNS configuration': 'Игнорировать системную конфигурацию DNS',
	'Network Probe Timeout (s)': 'Таймаут проверки сети (с)',
	'Maximum network connectivity check timeout': 'Максимальное время ожидания сетевого подключения',
	'Network Probe Address': 'Адрес проверки сети',
	'Address for network connectivity check': 'Адрес для проверки доступности сети',
	'Offline Mode': 'Офлайн режим',
	'Do not use remote encrypted servers': 'Не использовать удалённые зашифрованные серверы',
	'Load Balancing Strategy': 'Стратегия балансировки',
	'Load balancing strategy: wp2 (default), p2, p3, p4, p5, ph, first, random': 'Стратегия балансировки нагрузки: wp2 (по умолч.), p2, p3, p4, p5, ph, first, random',
	'Load Estimator': 'Оценщик нагрузки',
	'Continuously estimate latency and adjust balancing': 'Постоянно оценивать задержку и корректировать балансировку',
	'Hot Reload': 'Горячая перезагрузка',
	'Enable hot reload of configuration files': 'Включить горячую перезагрузку файлов конфигурации',
	'Enable DNS Cache': 'Включить DNS кэш',
	'Enable DNS cache to reduce latency': 'Включить DNS кэш для уменьшения задержки',
	'Cache Size': 'Размер кэша',
	'DNS cache size (number of entries)': 'Размер DNS кэша (количество записей)',
	'Min TTL (s)': 'Мин. TTL (с)',
	'Minimum TTL for cached entries': 'Минимальное TTL для кэшированных записей',
	'Max TTL (s)': 'Макс. TTL (с)',
	'Maximum TTL for cached entries': 'Максимальное TTL для кэшированных записей',
	'Min Negative Cache TTL (s)': 'Мин. TTL негативного кэша (с)',
	'Minimum TTL for negative entries': 'Минимальное TTL для негативных записей',
	'Max Negative Cache TTL (s)': 'Макс. TTL негативного кэша (с)',
	'Maximum TTL for negative entries': 'Максимальное TTL для негативных записей',
	'Block IPv6': 'Блокировать IPv6',
	'Immediately respond with empty answer to IPv6 queries': 'Немедленно отвечать пустым ответом на IPv6 запросы',
	'Block Unqualified': 'Блокировать бездоменные',
	'Respond to A/AAAA queries for names without domain': 'Отвечать на A/AAAA запросы для имён без домена',
	'Block Undelegated': 'Блокировать неделегированные',
	'Respond to queries for local zones': 'Отвечать на запросы для локальных зон',
	'Reject TTL (s)': 'TTL отклонения (с)',
	'TTL for synthetic responses when blocking': 'TTL для синтетических ответов при блокировке',
	'Certificate Refresh (min)': 'Обновление сертификатов (мин)',
	'Certificate reload delay in minutes': 'Задержка перезагрузки сертификатов в минутах',
	'Ignore Certificate Timestamp': 'Игнорировать время сертификата',
	'Do not verify certificate expiration on first connect': 'Не проверять срок действия сертификатов при первом подключении',
	'DNSCrypt Ephemeral Keys': 'Эфемерные ключи DNSCrypt',
	'Create unique key for each query': 'Создавать уникальный ключ для каждого запроса',
	'Disable TLS Sessions': 'Отключить TLS сессии',
	'Disable TLS session tickets': 'Отключить TLS сессионные билеты',
	'Log Level': 'Уровень логирования',
	'Log level: 0 (verbose) - 6 (errors only)': 'Уровень логирования: 0 (подробно) - 6 (только ошибки)',
	'Log File': 'Файл логов',
	'Path to log file': 'Путь к файлу логов',
	'Latest Log Only': 'Только последний лог',
	'Keep logs only from last run': 'Хранить логи только последнего запуска',
	'Use Syslog': 'Использовать syslog',
	'Use system logger': 'Использовать системный логгер',
	'Max Log Size (MB)': 'Макс. размер лога (МБ)',
	'Maximum log file size': 'Максимальный размер файла логов',
	'Max Log Age (days)': 'Макс. возраст лога (дни)',
	'How many days to keep log backups': 'Сколько дней хранить резервные копии логов',
	'Max Backups': 'Макс. резервных копий',
	'Maximum number of log backups': 'Максимальное количество резервных копий логов',
	'Enable Logging': 'Включить логирование',
	'Enable or disable logging (uncomment/comment logging lines)': 'Включить или выключить логирование (раскомментировать/закомментировать строки логирования)',
	'Configuration': 'Конфигурация',
	'View configuration file': 'Просмотр файла конфигурации',
	'Refresh': 'Обновить',
	'Loading...': 'Загрузка...',
	'CURRENT SERVER': 'ТЕКУЩИЙ СЕРВЕР',
	'SERVERS NOT DETERMINED': 'СЕРВЕРЫ НЕ ОПРЕДЕЛЕНЫ',
	'ERROR GETTING SERVERS': 'ОШИБКА ПОЛУЧЕНИЯ СЕРВЕРОВ',
	'Redirect DNS': 'Перенаправить DNS',
	'Method 1:': 'Способ 1:',
	'Method 2: SSH Terminal': 'Способ 2: SSH терминал',
	'Copy': 'Копировать',
	'Copied!': 'Скопировано!',
	'Enter listen address': 'Введите адрес прослушивания',
	'Log Viewer': 'Просмотр логов',
	'File:': 'Файл:',
	'Press "Refresh" to load logs': 'Нажмите "Обновить" для загрузки логов',
	'Save': 'Сохранить',
	'Select Server': 'Выбрать сервер',
	'Available Servers': 'Доступные серверы',
	'Search servers...': 'Поиск серверов...',
	'Protocol': 'Протокол',
	'Address': 'Адрес',
	'DNSSEC': 'DNSSEC',
	'No Logging': 'Без логирования',
	'No Filter': 'Без фильтра',
	'Description': 'Описание',
	'Select': 'Выбрать',
	'Close': 'Закрыть',
	'Loading servers...': 'Загрузка серверов...',
	'Error loading servers': 'Ошибка загрузки серверов',
	'Add to list': 'Добавить в список',
	'Clear': 'Очистить',
	'Search by name or address': 'Поиск по имени или адресу'
};

// Get translation
function i18n(key) {
	var lang = getCurrentLang();
	var trans = (lang === 'ru') ? translations_ru : translations;
	return trans[key] || translations[key] || key;
}

// Alias for shorter function name
function _(key) {
	return i18n(key);
}

// All view strings are literal text; LuCI E() parses scalar children as HTML.
function textElement(tag, attrs, children) {
	if (attrs === null || typeof attrs !== 'object' || Array.isArray(attrs)) {
		children = attrs;
		attrs = {};
	}
	if (typeof children === 'string' || typeof children === 'number') children = [children];
	return E(tag, attrs, children);
}

// Custom notification helper
function showNotification(title, message, type) {
	var existingNotifications = document.querySelectorAll('.cbi-notify, .alert-message, .luci-message');
	if (existingNotifications.length > 0) {
		existingNotifications.forEach(function(notif) {
			if (notif.parentNode) {
				notif.parentNode.removeChild(notif);
			}
		});
	}
	ui.addNotification(null, textElement('p', message), type);
}

var callServiceList = rpc.declare({
	object: 'service',
	method: 'list',
	params: ['name'],
	expect: { '': {} }
});

function getServiceStatus() {
	return L.resolveDefault(callServiceList(selectedInstance.service), {})
		.then(function(res) {
			var is_running = false;
			try {
				var instance = res[selectedInstance.service].instances[selectedInstance.instance];
				is_running = instance && instance.running === true;
			} catch (e) {}
			return is_running;
		});
}

function getCurrentServers() {
	if (!selectedInstance.running) return Promise.resolve([]);
	return readInstanceOutput(0).then(function(data) {
		var logContent = data.log || '';
		var lines = logContent.split('\n');
		var servers = [];
		
		for (var i = lines.length - 1; i >= 0 && servers.length < 3; i--) {
			var line = lines[i];
			var match = line.match(/Server with the lowest initial latency:\s*(\S+).*\(rtt:\s*(\d+(?:\.\d+)?)\s*ms\)/);
			if (match) {
				var serverName = match[1];
				var rtt = match[2];
				if (servers.indexOf(serverName + ' (' + rtt + 'ms)') === -1) {
					servers.push(serverName + ' (' + rtt + 'ms)');
				}
			}
			var match2 = line.match(/\[NOTICE\].*using\s+(\S+)/);
			if (match2) {
				var server = match2[1];
				if (servers.indexOf(server) === -1 && servers.length < 3) {
					servers.push(server);
				}
			}
		}
		
		return servers;
	});
}

function parseToml(content) { return forge.parseToml(content); }

// Field descriptions - English
var fieldDescriptions = {
	'listen_addresses': 'List of local addresses and ports to listen on',
	'max_clients': 'Maximum number of concurrent client connections',
	'user_name': 'Change user after socket creation',
	'server_names': 'List of specific servers (leave empty for all available)',
	'disabled_server_names': 'Servers to avoid',
	'ipv4_servers': 'Use servers with IPv4 support',
	'ipv6_servers': 'Use servers with IPv6 support',
	'dnscrypt_servers': 'Use servers with DNSCrypt protocol',
	'doh_servers': 'Use servers with DNS-over-HTTPS',
	'odoh_servers': 'Use servers with Oblivious DoH',
	'require_dnssec': 'Server must support DNSSEC',
	'require_nolog': 'Server must not log queries',
	'require_nofilter': 'Server must not use blocklists',
	'force_tcp': 'Always use TCP to connect to servers',
	'http3': 'Enable experimental HTTP/3 support',
	'http3_probe': 'Always try HTTP/3 first for DoH servers',
	'timeout': 'Timeout for DNS query response in milliseconds',
	'keepalive': 'Connection keepalive time in seconds',
	'proxy': 'SOCKS proxy URL. Example: socks5://dnscrypt:dnscrypt@127.0.0.1:9050 (default: off)',
	'http_proxy': 'HTTP/HTTPS proxy for DoH servers. Example: http://127.0.0.1:8888 (default: off)',
	'blocked_query_response': 'Response to blocked queries: refused, hinfo, nxdomain, a:IP (default: off)',
	'bootstrap_resolvers': 'Plain DNS resolvers to obtain server list',
	'ignore_system_dns': 'Ignore system DNS configuration',
	'netprobe_timeout': 'Maximum network connectivity check timeout',
	'netprobe_address': 'Address for network connectivity check',
	'offline_mode': 'Do not use remote encrypted servers',
	'lb_strategy': 'Load balancing strategy: wp2 (default), p2, p3, p4, p5, ph, first, random',
	'lb_estimator': 'Continuously estimate latency and adjust balancing',
	'enable_hot_reload': 'Enable hot reload of configuration files',
	'cache': 'Enable DNS cache to reduce latency',
	'cache_size': 'DNS cache size (number of entries)',
	'cache_min_ttl': 'Minimum TTL for cached entries',
	'cache_max_ttl': 'Maximum TTL for cached entries',
	'cache_neg_min_ttl': 'Minimum TTL for negative entries',
	'cache_neg_max_ttl': 'Maximum TTL for negative entries',
	'block_ipv6': 'Immediately respond with empty answer to IPv6 queries',
	'block_unqualified': 'Respond to A/AAAA queries for names without domain',
	'block_undelegated': 'Respond to queries for local zones',
	'reject_ttl': 'TTL for synthetic responses when blocking',
	'cert_refresh_delay': 'Certificate reload delay in minutes',
	'cert_ignore_timestamp': 'Do not verify certificate expiration on first connect',
	'dnscrypt_ephemeral_keys': 'Create unique key for each query',
	'tls_disable_session_tickets': 'Disable TLS session tickets',
	'log_level': 'Log level: 0 (verbose) - 6 (errors only)',
	'log_file': 'Path to log file',
	'log_file_latest': 'Keep logs only from last run',
	'use_syslog': 'Use system logger',
	'log_files_max_size': 'Maximum log file size',
	'log_files_max_age': 'How many days to keep log backups',
	'log_files_max_backups': 'Maximum number of log backups'
};

// Field descriptions - Russian
var fieldDescriptions_ru = {
	'listen_addresses': 'Список локальных адресов и портов для прослушивания',
	'max_clients': 'Максимальное количество одновременных подключений клиентов',
	'user_name': 'Сменить пользователя после создания сокетов',
	'server_names': 'Список конкретных серверов (оставьте пустым для всех доступных)',
	'disabled_server_names': 'Серверы, которых следует избегать',
	'ipv4_servers': 'Использовать серверы с поддержкой IPv4',
	'ipv6_servers': 'Использовать серверы с поддержкой IPv6',
	'dnscrypt_servers': 'Использовать серверы с протоколом DNSCrypt',
	'doh_servers': 'Использовать серверы с DNS-over-HTTPS',
	'odoh_servers': 'Использовать серверы с Oblivious DoH',
	'require_dnssec': 'Сервер должен поддерживать DNSSEC',
	'require_nolog': 'Сервер не должен вести логи запросов',
	'require_nofilter': 'Сервер не должен использовать блоклист',
	'force_tcp': 'Всегда использовать TCP для подключения к серверам',
	'http3': 'Включить экспериментальную поддержку HTTP/3',
	'http3_probe': 'Всегда пробовать HTTP/3 первым для DoH серверов',
	'timeout': 'Время ожидания ответа на DNS запрос в миллисекундах',
	'keepalive': 'Время поддержания соединения в секундах',
	'proxy': 'URL SOCKS прокси. Пример: socks5://dnscrypt:dnscrypt@127.0.0.1:9050 (по умолч.: выкл.)',
	'http_proxy': 'HTTP/HTTPS прокси для DoH серверов. Пример: http://127.0.0.1:8888 (по умолч.: выкл.)',
	'blocked_query_response': 'Ответ на заблокированные запросы: refused, hinfo, nxdomain, a:IP (по умолч.: выкл.)',
	'bootstrap_resolvers': 'Обычные DNS резолверы для получения списка серверов',
	'ignore_system_dns': 'Игнорировать системную конфигурацию DNS',
	'netprobe_timeout': 'Максимальное время ожидания сетевого подключения',
	'netprobe_address': 'Адрес для проверки доступности сети',
	'offline_mode': 'Не использовать удалённые зашифрованные серверы',
	'lb_strategy': 'Стратегия балансировки нагрузки: wp2 (по умолч.), p2, p3, p4, p5, ph, first, random',
	'lb_estimator': 'Постоянно оценивать задержку и корректировать балансировку',
	'enable_hot_reload': 'Включить горячую перезагрузку файлов конфигурации',
	'cache': 'Включить DNS кэш для уменьшения задержки',
	'cache_size': 'Размер DNS кэша (количество записей)',
	'cache_min_ttl': 'Минимальное TTL для кэшированных записей',
	'cache_max_ttl': 'Максимальное TTL для кэшированных записей',
	'cache_neg_min_ttl': 'Минимальное TTL для негативных записей',
	'cache_neg_max_ttl': 'Максимальное TTL для негативных записей',
	'block_ipv6': 'Немедленно отвечать пустым ответом на IPv6 запросы',
	'block_unqualified': 'Отвечать на A/AAAA запросы для имён без домена',
	'block_undelegated': 'Отвечать на запросы для локальных зон',
	'reject_ttl': 'TTL для синтетических ответов при блокировке',
	'cert_refresh_delay': 'Задержка перезагрузки сертификатов в минутах',
	'cert_ignore_timestamp': 'Не проверять срок действия сертификатов при первом подключении',
	'dnscrypt_ephemeral_keys': 'Создавать уникальный ключ для каждого запроса',
	'tls_disable_session_tickets': 'Отключить TLS сессионные билеты',
	'log_level': 'Уровень логирования: 0 (подробно) - 6 (только ошибки)',
	'log_file': 'Путь к файлу логов',
	'log_file_latest': 'Хранить логи только последнего запуска',
	'use_syslog': 'Использовать системный логгер',
	'log_files_max_size': 'Максимальный размер файла логов',
	'log_files_max_age': 'Сколько дней хранить резервные копии логов',
	'log_files_max_backups': 'Максимальное количество резервных копий логов'
};

// Get localized field description
function getFieldDescription(key) {
	var lang = getCurrentLang();
	var trans = (lang === 'ru') ? fieldDescriptions_ru : fieldDescriptions;
	return trans[key] || fieldDescriptions[key] || '';
}

function renderCheckbox(name, value, label, description) {
	var isChecked = (value === true);
	var descHtml = description ? textElement('div', { style: 'font-size:12px;color:#666;margin-top:2px' }, description) : '';
	return textElement('div', { class: 'cbi-value' }, [
		textElement('label', { class: 'cbi-value-title' }, label),
		textElement('div', { class: 'cbi-value-field' }, [
			textElement('input', { type: 'checkbox', name: name, checked: isChecked ? 'checked' : null }),
			descHtml
		])
	]);
}

function renderTextField(name, value, label, description, commentedValue, button) {
	var descHtml = description ? textElement('div', { style: 'font-size:12px;color:#666;margin-top:2px' }, description) : '';
	var strValue = (value !== undefined && value !== null) ? String(value) : '';
	var displayValue = strValue;
	var inputStyle = 'width:300px';
	
	if (button) {
		return textElement('div', { class: 'cbi-value' }, [
			textElement('label', { class: 'cbi-value-title' }, label),
			textElement('div', { class: 'cbi-value-field' }, [
				textElement('div', { style: 'display:flex;align-items:center' }, [
					textElement('input', { type: 'text', name: name, value: displayValue, style: inputStyle }),
					button
				]),
				descHtml
			])
		]);
	}
	
	return textElement('div', { class: 'cbi-value' }, [
		textElement('label', { class: 'cbi-value-title' }, label),
		textElement('div', { class: 'cbi-value-field' }, [
			textElement('input', { type: 'text', name: name, value: displayValue, style: inputStyle }),
			descHtml
		])
	]);
}

function renderNumberField(name, value, label, description) {
	var descHtml = description ? textElement('div', { style: 'font-size:12px;color:#666;margin-top:2px' }, description) : '';
	var displayValue = (value !== undefined && value !== null) ? String(value) : '0';
	return textElement('div', { class: 'cbi-value' }, [
		textElement('label', { class: 'cbi-value-title' }, label),
		textElement('div', { class: 'cbi-value-field' }, [
			textElement('input', { type: 'number', name: name, value: displayValue, style: 'width:100px' }),
			descHtml
		])
	]);
}

function renderSelect(name, value, label, options, description) {
	var opts = [];
	var displayValue = (value !== undefined && value !== null) ? String(value) : '';
	for (var i = 0; i < options.length; i++) {
		var opt = options[i];
		var isSelected = (String(opt[0]) === displayValue);
		opts.push(textElement('option', { value: opt[0], selected: isSelected ? 'selected' : null }, opt[1]));
	}
	var descHtml = description ? textElement('div', { style: 'font-size:12px;color:#666;margin-top:2px' }, description) : '';
	return textElement('div', { class: 'cbi-value' }, [
		textElement('label', { class: 'cbi-value-title' }, label),
		textElement('div', { class: 'cbi-value-field' }, [
			textElement('select', { name: name }, opts),
			descHtml
		])
	]);
}

function editorLabel(en, ru) { return getCurrentLang() === 'ru' ? ru : en; }
var fileMethods = {};
['stat', 'read', 'write', 'versions', 'version'].forEach(function(method) {
  var params = ['config', 'path'];
  if (method === 'write') params = params.concat(['content', 'expected', 'exists']);
  if (method === 'version') params.push('id');
  fileMethods[method] = rpc.declare({object:'dnscrypt-forge-files',method:method,params:params,expect:{'':{}}});
});
function fileCall(method, path) {
  var args = [CONFIG_FILE, path].concat(Array.prototype.slice.call(arguments, 2));
  return fileMethods[method].apply(null, args).then(function(result) {
    if (!result || result.error) throw new Error(result && result.error || 'Invalid file response');
    return result;
  });
}
function editorError(error) { showNotification(null, error.message || String(error), 'error'); }
function historyEditor(textarea, path, initial) {
  var states = [{value:initial,start:0,end:0}], index = 0, baseline = initial, busy = false;
  var undo, redo, count, lastTyping = 0;
  function refresh() { undo.disabled = index === 0; redo.disabled = index === states.length-1; count.textContent = (index+1)+' / '+states.length; }
  function record(event) {
    if (states[index].value === textarea.value) return;
    var now=Date.now(), previous=states[index];
    var typing=event && event.inputType==='insertText';
    var next={value:textarea.value,start:textarea.selectionStart,end:textarea.selectionEnd};
    var continuous=typing && lastTyping && now-lastTyping<700 && index>0 && index===states.length-1
      && next.start===next.end && previous.start===previous.end
      && next.end===previous.end+next.value.length-previous.value.length;
    lastTyping=typing ? now : 0;
    if(continuous) {states[index]=next;refresh();return;}
    states.splice(index+1); states.push(next);
    if (states.length > 100) states.shift();
    index = states.length-1; refresh();
  }
  function step(delta) {
    record(); lastTyping=0; var next = index+delta;
    if (next<0 || next>=states.length) return;
    index=next; textarea.value=states[index].value;
    textarea.focus(); textarea.setSelectionRange(states[index].start,states[index].end); refresh();
  }
  textarea.addEventListener('input',record);
  textarea.addEventListener('keydown',function(event) {
    if (!(event.ctrlKey || event.metaKey)) return;
    var key=event.key.toLowerCase();
    if (key==='z' || key==='y') { event.preventDefault(); step(key==='y' || event.shiftKey ? 1 : -1); }
  });
  undo=textElement('button',{type:'button',class:'btn',click:function(){step(-1);}},editorLabel('Undo','Назад'));
  redo=textElement('button',{type:'button',class:'btn',click:function(){step(1);}},editorLabel('Redo','Вперёд'));
  count=textElement('span',{style:'margin:0 12px'},'');
  var versions=textElement('button',{type:'button',class:'btn',click:function() {
    if (busy) return; busy=true;
    fileCall('versions',path()).then(function(result) {
      var nodes=[textElement('p',{},editorLabel('Choose a saved version to preview in the editor. Save explicitly to restore it.','Выберите версию для загрузки в редактор. Для восстановления нажмите «Сохранить».'))];
      (result.versions || []).forEach(function(item) {
        nodes.push(textElement('button',{type:'button',class:'btn',style:'display:block;margin:8px 0',click:function() {
          fileCall('version',path(),item.id).then(function(saved) {
            textarea.value=saved.content; record(); ui.hideModal();
          }).catch(editorError);
        }},new Date(item.time*1000).toLocaleString()+' · '+item.id));
      });
      if (!(result.versions || []).length) nodes.push(textElement('p',{},editorLabel('No saved versions yet. Previous contents are saved before each write.','Версий пока нет. Предыдущее содержимое сохраняется перед каждой записью.')));
      nodes.push(textElement('button',{type:'button',class:'btn',click:function(){ui.hideModal();}},i18n('Close')));
      ui.showModal(editorLabel('Saved versions (last 10)','Сохранённые версии (последние 10)'),nodes);
    }).catch(editorError).finally(function(){busy=false;});
  }},editorLabel('Saved versions','Сохранённые версии'));
  refresh();
  return {toolbar:textElement('div',{style:'display:flex;gap:8px;align-items:center;margin:10px 0;flex-wrap:wrap'},[undo,redo,count,versions]),
    dirty:function(){return textarea.value!==baseline;},
    reset:function(value){lastTyping=0;baseline=value;textarea.value=value;states=[{value:value,start:0,end:0}];index=0;refresh();},
    saved:function(value){lastTyping=0;baseline=value;}, record:record};
}
function tableHeader(line) {
  var header = line.match(/^\s*\[((?:"(?:\\.|[^"\\])*"|'[^']*'|[^\]"'])*)\]\s*(?:#.*)?$/);
  if (header) return header[1].trim();
  return /^\s*\[\[/.test(line) ? '[]' : null;
}

function staticServerName(section) {
  if (!section) return null;
  var parts = section.match(/^(?:static|'static'|"static")\s*\.\s*(?:([A-Za-z0-9_-]+)|'([^']*)'|"((?:\\.|[^"\\])*)")$/);
  if (!parts) return null;
  if (parts[3] === undefined) return parts[1] || parts[2];
  return parts[3].replace(/\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|(["\\bfnrt]))/g, function(escape, short, long, simple) {
    if (simple) return JSON.parse('"' + escape + '"');
    var code = parseInt(short || long, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : escape;
  });
}

function sectionValue(content, section, key) {
  var current='', result;
  content.split('\n').forEach(function(line) {
    var header = tableHeader(line);
    if (header !== null) current = header;
    if (current===section && new RegExp('^\\s*'+key+'\\s*=').test(line)) result=forge.parseToml(line)[key];
  });
  return result;
}
function sectionUpdate(content, section, key, value) {
  if (!section) { var updates={};updates[key]=value;return forge.updateToml(content,updates); }
  var lines=content.split('\n'), start=-1, end=lines.length;
  for (var i=0;i<lines.length;i++) {
    var header = tableHeader(lines[i]);
    if (header !== null && start>=0) {end=i;break;}
    if (header === section) start=i;
  }
  var assignment=key+' = '+JSON.stringify(value);
  if (start<0) return content.replace(/\s*$/,'')+'\n\n['+section+']\n'+assignment+'\n';
  for (var j=start+1;j<end;j++) if (new RegExp('^\\s*'+key+'\\s*=').test(lines[j])) {lines[j]=assignment;return lines.join('\n');}
  lines.splice(end,0,assignment);return lines.join('\n');
}
function commitEditorConfig(content) {
  var fields=snapshotFields(document.getElementById('dnscrypt-proxy-form'));
  var raw=document.getElementById('config-textarea');
  if ((Object.keys(fields).some(function(key){return fields[key]!==originalFields[key];}) || raw && raw.value!==loadedConfig || activeFileEditors.some(function(editor){return editor.dirty();}))
    && !window.confirm(i18n('Discard unsaved changes?'))) return Promise.resolve(false);
  return writeConfig(content).then(function(){window.location.reload();return true;});
}
function staticServersPanel() {
  var name=textElement('input',{type:'text',placeholder:editorLabel('Server name','Имя сервера'),style:'width:220px'});
  var stamp=textElement('input',{type:'text',placeholder:'sdns://...',style:'width:100%;font-family:monospace'});
  var list=textElement('div',{}), existing=[];
  loadedConfig.split('\n').forEach(function(line) {
    var section = tableHeader(line);
    var server = staticServerName(section);
    if (server === null) return;
    var value = sectionValue(loadedConfig,section,'stamp') || '';
    existing.push({name:server,stamp:value});
    list.appendChild(textElement('div',{style:'margin:8px 0'},[
      textElement('strong',{},server+' '),textElement('code',{style:'display:block;overflow-wrap:anywhere;margin:6px 0'},value),textElement('button',{type:'button',class:'btn',click:function(){selection.value=server;name.value=server;stamp.value=value;}},editorLabel('Edit','Изменить')),
      textElement('button',{type:'button',class:'btn',style:'margin-left:8px',click:function() {
        if (!window.confirm(editorLabel('Remove this custom server?','Удалить этот кастомный сервер?'))) return;
        var lines=loadedConfig.split('\n'), removing=false;
        var content=lines.filter(function(text) {
          var header = tableHeader(text);
          if (header !== null) removing = staticServerName(header) === server;
          return !removing;
        }).join('\n');
        var servers=forge.parseToml(content).server_names;
        if(Array.isArray(servers)) content=forge.updateToml(content,{server_names:servers.filter(function(item){return item!==server;})});
        commitEditorConfig(content).catch(editorError);
      }},editorLabel('Remove','Удалить'))
    ]));
  });
  var selection=textElement('select',{id:'custom-server-selection',change:function(){
    var found=existing.filter(function(item){return item.name===selection.value;})[0];
    name.value=found?found.name:'';stamp.value=found?found.stamp:'';
  }},existing.map(function(item){return textElement('option',{value:item.name},item.name);}).concat([textElement('option',{value:''},editorLabel('Add new server','Добавить новый сервер'))]));
  if(existing.length) {name.value=existing[0].name;stamp.value=existing[0].stamp;}
  return textElement('details',{id:'custom-servers',style:'margin-top:20px',open:existing.length?'open':null},[
    textElement('summary',{style:'cursor:pointer;font-weight:bold'},editorLabel('Custom servers (DNS stamps)','Кастомные серверы (DNS stamps)')),
    textElement('p',{},editorLabel('Add or edit a static server, then select its name in Server Names. Saving does not restart DNS.','Добавьте или измените сервер, затем выберите его имя в Server Names. Сохранение не перезапускает DNS.')),
    list,selection,textElement('p',{},editorLabel('Selected server name and saved DNS stamp:','Имя выбранного сервера и сохранённый DNS stamp:')),name,stamp,textElement('button',{type:'button',class:'btn',style:'margin-top:10px',click:function() {
      var section = loadedConfig.split('\n').map(tableHeader).find(function(header) {
        return staticServerName(header) === name.value;
      });
      if ((!section && !/^[A-Za-z0-9_-]{1,64}$/.test(name.value)) || !/^sdns:\/\/[A-Za-z0-9_-]+$/.test(stamp.value)) {editorError(new Error(editorLabel('Enter a valid name and DNS stamp.','Укажите корректное имя и DNS stamp.')));return;}
      commitEditorConfig(sectionUpdate(loadedConfig,section || 'static.'+name.value,'stamp',stamp.value)).catch(editorError);
    }},editorLabel('Save custom server','Сохранить кастомный сервер'))
  ]);
}
var ruleKinds = [
 ['forwarding','', 'forwarding_rules','forwarding-rules.txt','Forwarding','Перенаправление DNS'],
 ['cloaking','', 'cloaking_rules','cloaking-rules.txt','Cloaking','Собственные DNS-записи'],
 ['blocked_names','blocked_names','blocked_names_file','blocked-names.txt','Blocked domains','Блокировка доменов'],
 ['blocked_ips','blocked_ips','blocked_ips_file','blocked-ips.txt','Blocked IPs','Блокировка IP'],
 ['allowed_names','allowed_names','allowed_names_file','allowed-names.txt','Allowed domains','Исключения доменов'],
 ['allowed_ips','allowed_ips','allowed_ips_file','allowed-ips.txt','Allowed IPs','Исключения IP'],
 ['captive','captive_portals','map_file','captive-portals.txt','Captive portals','Captive portals']
];
var activeFileEditors=[];
function ruleEditorPanel(kinds) {
  var entries=ruleKinds.filter(function(item){return kinds.indexOf(item[0])>=0;}), kind=entries[0], expected='', exists=false, currentPath='', ready=false, busy=false;
  var selection=textElement('select',{},entries.map(function(item){return textElement('option',{value:item[0]},editorLabel(item[4],item[5]));}));
  var path=textElement('input',{type:'text',style:'width:100%;font-family:monospace'});
  var enabled=textElement('input',{type:'checkbox',disabled:true,class:'rules-enabled'});
  var enabledLabel=textElement('span',{});
  var status=textElement('p',{}), connection=textElement('p',{class:'rule-connection'}), connectButton, disconnectButton;
  function connectionStatus() {
    var configured=sectionValue(loadedConfig,kind[1],kind[2]);
    var absolute=configured && (configured.charAt(0)==='/'?configured:CONFIG_FILE.replace(/[^/]+$/,'')+configured);
    var same=!!absolute && absolute===path.value;
    enabled.checked=!!absolute;
    enabledLabel.textContent=absolute?editorLabel('Enabled in TOML','Включено в TOML'):editorLabel('Disabled in TOML','Выключено в TOML');
    connection.textContent=same?editorLabel('This file is already used by the selected instance. Save edits; no need to enable it again.','Этот файл уже используется выбранным инстансом. Сохраните правки; повторно включать его не нужно.'):
      editorLabel('This file is not used by the selected instance. Configured file: ','Этот файл не используется выбранным инстансом. Файл в конфигурации: ')+(absolute || editorLabel('none','не задан'));
    if(connectButton)connectButton.disabled=same;
    if(disconnectButton)disconnectButton.disabled=!absolute;
  }
  var textarea=textElement('textarea',{style:'width:100%;min-height:300px;font-family:monospace;box-sizing:border-box',spellcheck:false,disabled:true},'');
  var editor=historyEditor(textarea,function(){return currentPath || path.value;},'');
  activeFileEditors.push(editor);
  function choose() {
    var file=sectionValue(loadedConfig,kind[1],kind[2]) || kind[3];
    path.value=file.charAt(0)==='/'?file:CONFIG_FILE.replace(/[^/]+$/,'')+file;
    ready=false;textarea.disabled=true;editor.reset('');connectionStatus();
    status.textContent=editorLabel('Load the file before editing. Files must be .txt or .overall under /etc/dnscrypt-proxy2/, up to 1024 KiB.','Загрузите файл перед правкой. Поддерживаются .txt и .overall внутри /etc/dnscrypt-proxy2/, до 1024 КиБ.');
  }
  selection.addEventListener('change',function(){
    if(editor.dirty() && !window.confirm(i18n('Discard unsaved changes?'))) {selection.value=kind[0];return;}
    kind=entries.filter(function(item){return item[0]===selection.value;})[0];choose();
  });
  path.addEventListener('input',connectionStatus);
  choose();
  function run(action) {if(busy)return;busy=true;Promise.resolve().then(action).catch(editorError).finally(function(){busy=false;});}
  var panel=textElement('div',{},[
    textElement('table',{class:'table rule-settings'},entries.map(function(item){var configured=sectionValue(loadedConfig,item[1],item[2]);return textElement('tr',{},[textElement('td',{},editorLabel(item[4],item[5])),textElement('td',{},[textElement('input',{type:'checkbox',disabled:true,checked:configured?'checked':null}),editorLabel(configured?'Enabled':'Disabled',configured?'Включено':'Выключено')]),textElement('td',{style:'overflow-wrap:anywhere'},configured || '—')]);})),
    selection,textElement('label',{style:'display:block;margin:10px 0'},[enabled,enabledLabel]),path,connection,textElement('p',{},editorLabel('Save edits the file. Use this file changes the TOML reference; Stop using rules removes that reference and keeps the file. Restart DNS separately to apply changes.','Сохранить — записать правки в файл. Использовать этот файл — указать его путь в TOML. Не использовать правила — убрать ссылку, сохранив сам файл. Изменения применяются после отдельного перезапуска DNS.')),status,
    textElement('div',{style:'display:flex;gap:8px;flex-wrap:wrap'},[
      textElement('button',{type:'button',class:'btn',click:function(){run(function(){
        if(editor.dirty() && !window.confirm(i18n('Discard unsaved changes?')))return;
        var requestedPath=path.value, requestedKind=kind;
        function checkSelection() {
          if (path.value !== requestedPath || kind !== requestedKind)
            throw new Error(editorLabel('Rule selection changed; load the file again.', 'Выбор правил изменился. Загрузите файл заново.'));
        }
        status.textContent=editorLabel('Checking file size…','Проверяю размер файла…');
        return fileCall('stat',requestedPath).then(function(info){
          checkSelection();
          if(!info.editable) {
            ready=false;textarea.disabled=true;editor.reset('');
            status.textContent=editorLabel('Not loaded: ','Файл не загружен: ')+(info.size/1048576).toFixed(2)+' MiB. '+editorLabel('The web editor limit is 1024 KiB. Edit this file manually over SSH; its existing TOML reference is kept.','Лимит веб-редактора — 1024 КиБ. Правьте этот файл вручную через SSH; ссылка в TOML сохраняется.');
            throw new Error(status.textContent);
          }
          return fileCall('read',requestedPath);
        }).then(function(result){
          checkSelection();
          currentPath=requestedPath;expected=result.content;exists=result.exists;ready=true;textarea.disabled=false;editor.reset(expected);
          status.textContent=exists?editorLabel('Loaded. Save writes the file; restart the service separately.','Загружен. Сохранение записывает файл; перезапуск выполняется отдельно.'):editorLabel('New file: enter rules and save, then connect it to the configuration.','Новый файл: добавьте правила, сохраните, затем подключите к конфигурации.');
          return Promise.all(allInstances.map(function(instance){return fs.read(instance.config).then(function(content){var linked=sectionValue(content,kind[1],kind[2]);if(linked && linked.charAt(0)!=='/')linked=instance.config.replace(/[^/]+$/,'')+linked;return linked===currentPath?instance.id:null;}).catch(function(){return null;});})).then(function(shared){shared=shared.filter(Boolean);if(shared.length>1)status.textContent+=' '+editorLabel('Shared by: ','Общий для: ')+shared.join(', ');});
        });
      });}},editorLabel('Load file','Загрузить файл')),
      textElement('button',{type:'button',class:'btn',click:function(){run(function(){
        if(!ready || currentPath!==path.value)throw new Error(editorLabel('Load this file first.','Сначала загрузите этот файл.'));
        var value=textarea.value;
        return fileCall('write',currentPath,value,expected,exists).then(function(){expected=value;exists=true;editor.saved(value);status.textContent=editorLabel('Saved. Previous contents are in Saved versions.','Сохранено. Предыдущее содержимое доступно в сохранённых версиях.');});
      });}},i18n('Save')),
      connectButton=textElement('button',{type:'button',class:'btn',click:function(){run(function(){
        if(!ready || currentPath!==path.value || !exists || editor.dirty())throw new Error(editorLabel('Load and save the file first.','Сначала загрузите и сохраните файл.'));
        return commitEditorConfig(sectionUpdate(loadedConfig,kind[1],kind[2],currentPath));
      });}},editorLabel('Use this file for this instance','Использовать этот файл для инстанса')),
      disconnectButton=textElement('button',{type:'button',class:'btn',click:function(){run(function(){
        if(!window.confirm(editorLabel('Stop using these rules for this instance? The file is kept.','Не использовать эти правила для инстанса? Сам файл останется.')))return;
        var content=loadedConfig;
        if(!kind[1]) content=forge.updateToml(content,(function(){var x={};x[kind[2]]=null;return x;})());
        else content=sectionUpdate(content,kind[1],kind[2],'');
        return commitEditorConfig(content);
      });}},editorLabel('Stop using these rules','Не использовать эти правила'))
    ]),editor.toolbar,textarea
  ]);
  connectionStatus();return panel;
}

return view.extend({
	load: function() {
		var self = this;
		return Promise.all([getSystemLanguage(), callServiceList(), fs.list('/etc/init.d'), L.resolveDefault(fs.list('/etc/rc.d'), null)]).then(function(data) {
			var names = data[2].filter(function(entry) { return forge.safeService(entry.name); });
			return Promise.all(names.map(function(entry) {
				return fs.read('/etc/init.d/' + entry.name).then(function(content) { return [entry.name, content]; });
			})).then(function(entries) {
				var scripts = {};
				entries.forEach(function(entry) { scripts[entry[0]] = entry[1]; });
				allInstances = forge.discover(data[1], scripts);
				if (!allInstances.length) throw new Error(i18n('No DNSCrypt instances found.'));
				var requested = new URL(window.location.href).searchParams.get('instance');
				selectedInstance = allInstances.find(function(row) { return row.id === requested; });
				if (requested && !selectedInstance) throw new Error(i18n('Selected instance no longer exists.'));
				selectedInstance = selectedInstance || allInstances[0];
				CONFIG_FILE = selectedInstance.config;
				INIT_SCRIPT = '/etc/init.d/' + selectedInstance.service;
				allInstances.forEach(function(row) {
					row.autostart = data[3] === null ? null : serviceAutostart(data[3], row.service);
				});
				autostartEnabled = selectedInstance.autostart;
				return Promise.all(allInstances.map(function(row) {
					return fs.read(row.config).then(function(content) {
						row.listenAddresses = forge.parseToml(content).listen_addresses;
						if (row.id === selectedInstance.id) self.configContent = loadedConfig = content;
					}).catch(function(error) {
						if (row.id === selectedInstance.id) throw error;
						row.listenAddresses = null;
					});
				})).then(function() { return selectedInstance.running; });
			});
		});
	},

	handleSave: function() {
		return this.saveConfig().then(function() {
			showNotification(null, i18n('Configuration saved. Restart service to apply changes.'), 'info');
		});
	},
	
	handleSaveApply: function() {
		var self = this;
		var restartNeeded = false;
		return withServiceAction(function() {
			return callServiceList(selectedInstance.service).then(function(services) {
				var service = services[selectedInstance.service];
				var instance = service && service.instances && service.instances[selectedInstance.instance];
				restartNeeded = !!(instance && instance.running);
				return self.saveConfig();
			}).then(function() {
				if (restartNeeded) return runServiceAction('restart');
			});
		}).then(function() {
			showNotification(null, restartNeeded ? i18n('Configuration saved and service restarted') :
				editorLabel('Configuration saved. Service remains stopped; use Start to apply changes.', 'Конфигурация сохранена. Сервис остаётся остановленным; нажмите Старт для применения изменений.'), 'info');
		}).catch(function(e) {
			showNotification(null, i18n('Error') + ': ' + (e.message || JSON.stringify(e)), 'error');
		});
	},
	
	handleReset: function() {
		window.location.reload();
	},
	
	saveConfig: function() {
		var self = this;
        if (activeFileEditors.some(function(editor){return editor.dirty();})) return Promise.reject(new Error(editorLabel('Save or discard rule-file edits first.','Сначала сохраните или отмените правки файла правил.')));
		var raw = document.getElementById('config-textarea');
		if (raw && raw.value !== self.configContent) return Promise.reject(new Error(i18n('Save raw edits with the Save button in the Configuration tab.')));
		
		function getValue(name) {
			var el = document.querySelector('#dnscrypt-proxy-form [name="' + name + '"]');
			return el ? el.value : '';
		}
		
		function getCheckbox(name) {
			var el = document.querySelector('#dnscrypt-proxy-form [name="' + name + '"]');
			return el ? el.checked : false;
		}
		
		function numberValue(name, fallback) {
			var text = getValue(name).trim();
			if (!text) return fallback;
			if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new Error(i18n('Invalid number') + ': ' + name);
			return Number(text);
		}

		return Promise.resolve(loadedConfig).then(function(originalContent) {
			var updates = {};
			var enableLogging = getCheckbox('enable_logging');
			
			updates['listen_addresses'] = getValue('listen_addresses').split(',').map(function(s) { return s.trim(); });
			updates['max_clients'] = numberValue('max_clients', 250);
			updates['user_name'] = getValue('user_name').trim() || null;
			updates['server_names'] = getValue('server_names').trim() ? getValue('server_names').split(',').map(function(s) { return s.trim(); }) : [];
			updates['disabled_server_names'] = getValue('disabled_server_names').trim() ? getValue('disabled_server_names').split(',').map(function(s) { return s.trim(); }) : [];
			updates['ipv4_servers'] = getCheckbox('ipv4_servers');
			updates['ipv6_servers'] = getCheckbox('ipv6_servers');
			updates['dnscrypt_servers'] = getCheckbox('dnscrypt_servers');
			updates['doh_servers'] = getCheckbox('doh_servers');
			updates['odoh_servers'] = getCheckbox('odoh_servers');
			updates['require_dnssec'] = getCheckbox('require_dnssec');
			updates['require_nolog'] = getCheckbox('require_nolog');
			updates['require_nofilter'] = getCheckbox('require_nofilter');
			updates['force_tcp'] = getCheckbox('force_tcp');
			updates['http3'] = getCheckbox('http3');
			updates['http3_probe'] = getCheckbox('http3_probe');
			updates['timeout'] = numberValue('timeout', 5000);
			updates['keepalive'] = numberValue('keepalive', 30);
			updates['proxy'] = getValue('proxy').trim() || null;
			updates['http_proxy'] = getValue('http_proxy').trim() || null;
			updates['blocked_query_response'] = getValue('blocked_query_response').trim() || null;
			updates['bootstrap_resolvers'] = getValue('bootstrap_resolvers').split(',').map(function(s) { return s.trim(); });
			updates['ignore_system_dns'] = getCheckbox('ignore_system_dns');
			updates['netprobe_timeout'] = numberValue('netprobe_timeout', 60);
			updates['netprobe_address'] = getValue('netprobe_address').trim() || '9.9.9.9:53';
			updates['offline_mode'] = getCheckbox('offline_mode');
			updates['lb_strategy'] = getValue('lb_strategy').trim() || 'wp2';
			updates['lb_estimator'] = getCheckbox('lb_estimator');
			updates['enable_hot_reload'] = getCheckbox('enable_hot_reload');
			updates['cache'] = getCheckbox('cache');
			updates['cache_size'] = numberValue('cache_size', 4096);
			updates['cache_min_ttl'] = numberValue('cache_min_ttl', 2400);
			updates['cache_max_ttl'] = numberValue('cache_max_ttl', 86400);
			updates['cache_neg_min_ttl'] = numberValue('cache_neg_min_ttl', 60);
			updates['cache_neg_max_ttl'] = numberValue('cache_neg_max_ttl', 600);
			updates['block_ipv6'] = getCheckbox('block_ipv6');
			updates['block_unqualified'] = getCheckbox('block_unqualified');
			updates['block_undelegated'] = getCheckbox('block_undelegated');
			updates['reject_ttl'] = numberValue('reject_ttl', 10);
			updates['cert_refresh_delay'] = numberValue('cert_refresh_delay', 240);
			updates['cert_ignore_timestamp'] = getCheckbox('cert_ignore_timestamp');
			updates['dnscrypt_ephemeral_keys'] = getCheckbox('dnscrypt_ephemeral_keys');
			updates['tls_disable_session_tickets'] = getCheckbox('tls_disable_session_tickets');
			updates['log_level'] = numberValue('log_level', 2);
			var logFile = getValue('log_file').trim();
			if (!logFile && enableLogging) logFile = 'dnscrypt-proxy.log';
			updates['log_file'] = logFile || null;
			updates['log_file_latest'] = getCheckbox('log_file_latest');
			updates['use_syslog'] = getCheckbox('use_syslog');
			updates['log_files_max_size'] = numberValue('log_files_max_size', 10);
			updates['log_files_max_age'] = numberValue('log_files_max_age', 7);
			updates['log_files_max_backups'] = numberValue('log_files_max_backups', 1);
			
			var fields = snapshotFields(document.getElementById('dnscrypt-proxy-form'));
			Object.keys(updates).forEach(function(key) {
				if (fields[key] === originalFields[key]) delete updates[key];
			});
			if (fields.enable_logging !== originalFields.enable_logging) {
				updates.log_file = fields.enable_logging ? (getValue('log_file').trim() || 'dnscrypt-proxy.log') : null;
			}
			var newContent = forge.updateToml(originalContent, updates);
			return writeConfig(newContent).then(function() {
				self.configContent = newContent;
				originalFields = fields;
				var textarea = document.getElementById('config-textarea');
				if (textarea) textarea.value = newContent;
			});
		});
	},

	render: function(isRunning) {
		var self = this;
		var config = parseToml(this.configContent || '');
		var autostartStatus = textElement('span', {}, autostartLabel(autostartEnabled));
		var autostartSection = textElement('div', { class: 'cbi-section', style: 'margin-top:24px' }, [
			textElement('label', { style: 'display:flex;align-items:center;gap:8px' }, [
				textElement('input', {
					id: 'service-autostart', type: 'checkbox',
					checked: autostartEnabled ? 'checked' : null,
					disabled: autostartEnabled === null ? 'disabled' : null,
					change: function(event) {
						var checkbox = event.target, requested = checkbox.checked;
						setActionBusy(true);
						checkedExec(INIT_SCRIPT, [requested ? 'enable' : 'disable']).then(function() {
							return fs.list('/etc/rc.d').catch(function(error) { autostartEnabled = null; throw error; });
						}).then(function(entries) {
							autostartEnabled = serviceAutostart(entries, selectedInstance.service);
							if (autostartEnabled !== requested) throw new Error(editorLabel('Autostart setting was not applied.', 'Настройка автозапуска не применилась.'));
							showNotification(null, editorLabel('Autostart setting saved. Running state unchanged.', 'Настройка автозапуска сохранена. Состояние процесса не изменено.'), 'info');
						}).catch(function(error) {
							showNotification(null, error.message, 'error');
						}).finally(function() {
							checkbox.checked = !!autostartEnabled;
							autostartStatus.textContent = autostartLabel(autostartEnabled);
							allInstances.forEach(function(row) {
								if (row.service !== selectedInstance.service) return;
								row.autostart = autostartEnabled;
								var cell = document.getElementById('instance-autostart-' + row.id);
								if (cell) cell.textContent = autostartLabel(row.autostart);
							});
							setActionBusy(false);
						});
					}
				}),
				editorLabel('Start on boot', 'Запускать при загрузке'), autostartStatus
			]),
			textElement('p', { style: 'font-size:12px;color:#666' }, editorLabel(
				'Saved immediately. Controls startup after reboot; does not start or stop the service now.',
				'Сохраняется сразу. Управляет запуском после перезагрузки; сейчас сервис не запускает и не останавливает.')),
			selectedInstance.shared ? textElement('p', {}, editorLabel('Applies to all instances of this service.', 'Применяется ко всем инстансам этого сервиса.')) : null
		].filter(function(node) { return node !== null; }));
		
		// Status section with styled badge
		var statusSection = textElement('div', { class: 'cbi-section' }, [
			textElement('div', { style: 'display:flex;align-items:center;gap:10px' }, [
				textElement('span', { style: 'font-weight:bold;font-size:16px' }, i18n('Service Status') + ': '),
				textElement('span', { id: 'service_status' }, isRunning ?
					textElement('span', { 
						style: 'display:inline-flex;align-items:center;padding:2px 10px;background:#4caf50;color:#fff;border-radius:12px;font-size:12px;font-weight:bold'
					}, [
						textElement('span', { 
							style: 'width:6px;height:6px;background:#fff;border-radius:50%;margin-right:6px'
						}),
						i18n('RUNNING')
					]) :
					textElement('span', { 
						style: 'display:inline-flex;align-items:center;padding:2px 10px;background:#f44336;color:#fff;border-radius:12px;font-size:12px;font-weight:bold'
					}, [
						textElement('span', { 
							style: 'width:6px;height:6px;background:#fff;border-radius:50%;margin-right:6px'
						}),
						i18n('NOT RUNNING')
					])
				)
			])
		]);
		
		// Control buttons with different colors
		var controlSection = textElement('div', { class: 'cbi-section', style: 'margin-top:15px' }, [
			textElement('button', {
				id: 'btn_start',
				type: 'button',
				class: 'btn',
				style: 'background:#4caf50;color:#fff;border:none;padding:2px 16px;border-radius:4px;cursor:pointer;margin-right:5px',
				disabled: (selectedInstance.shared || isRunning) ? 'disabled' : null,
				click: function(e) {
					e.preventDefault();
					control('start').then(function() {
						showNotification(null, i18n('Service started'), 'info');
					}).catch(function(err) {
						showNotification(null, err.message || JSON.stringify(err), 'error');
					});
				}
			}, [i18n('Start')]),
			textElement('button', {
				id: 'btn_stop',
				type: 'button',
				class: 'btn',
				style: 'background:#f44336;color:#fff;border:none;padding:2px 16px;border-radius:4px;cursor:pointer;margin-right:5px',
				disabled: (selectedInstance.shared || !isRunning) ? 'disabled' : null,
				click: function(e) {
					e.preventDefault();
					control('stop').then(function() {
						showNotification(null, i18n('Service stopped'), 'info');
					}).catch(function(err) {
						showNotification(null, err.message || JSON.stringify(err), 'error');
					});
				}
			}, [i18n('Stop')]),
			textElement('button', {
				id: 'btn_restart',
				disabled: selectedInstance.shared ? 'disabled' : null,
				type: 'button',
				class: 'btn',
				style: 'background:#2196f3;color:#fff;border:none;padding:2px 16px;border-radius:4px;cursor:pointer',
				click: function(e) {
					e.preventDefault();
					control('restart').then(function() {
						showNotification(null, i18n('Configuration reloaded'), 'info');
					}).catch(function(err) {
						showNotification(null, err.message || JSON.stringify(err), 'error');
					});
				}
			}, [i18n('Restart')])
		]);
		
        activeFileEditors=[];
        var tabs = [
            {id:'general',label:i18n('General')},{id:'servers',label:i18n('Servers')},
            {id:'catalog',label:editorLabel('Resolver catalog','Каталог DNS')},{id:'network',label:i18n('Network')},
            {id:'filters',label:i18n('Filters')},{id:'rules',label:editorLabel('Rules','Правила')},
            {id:'logging',label:i18n('Logging')},{id:'config_view',label:i18n('Configuration')},
            {id:'advanced',label:editorLabel('Advanced','Расширенные')}
        ];

		var tabContent = {};
		var commented = config._commented || {};
		
		// Server selection button
        function confirmServerSelection(input, selected, inline) {
            input.value=selected.join(',');
            input.dispatchEvent(new Event('input',{bubbles:true}));
            var message=editorLabel('Server selection updated: ','Выбор серверов обновлён: ')+selected.length+'. '+
                (selected.length?selected.join(', '):editorLabel('Selection cleared.','Выбор очищен.'))+' '+
                editorLabel('Settings are not saved yet. Click Save or Save & Apply to keep this selection.','Настройки ещё не сохранены. Нажмите Сохранить или Сохранить и применить, чтобы сохранить выбор.');
            if(inline) document.getElementById('catalog-selection-feedback').textContent=message;
            else showNotification(null,message,'info');
        }
		function createResolverList(id) {
			return textElement('div', { id: id, style: 'max-height:50vh;overflow-y:auto' }, [
				textElement('div', { style: 'padding:20px;text-align:center' }, i18n('Loading servers...'))
			]);
		}

		function openServerSelector(inline) {
				var serverList = createResolverList(inline ? 'catalog-server-list' : 'server-list-modal');
				// Use LuCI's showModal
				var selectorNodes = [
					textElement('p', { class: 'cbi-section-descr' }, i18n('Search by name or address')),
					textElement('input', {
						type: 'text',
						class: 'cbi-input-text',
						style: 'width:100%;margin-bottom:15px',
						placeholder: i18n('Search by name or address'),
						input: function(e) {
							var search = e.target.value.toLowerCase();
							var rows = serverList.querySelectorAll('.server-row');
							rows.forEach(function(row) {
								var text = row.textContent.toLowerCase();
								row.style.display = text.includes(search) ? '' : 'none';
							});
						}
					}),
					serverList,
					textElement('div', { style: 'margin-top:15px;display:flex;justify-content:space-between' }, [
						textElement('button', {
							type: 'button',
							class: 'btn cbi-button cbi-button-save',
							click: function() {
								// Update the input field with selected servers (comma-separated, no spaces)
								var input = document.querySelector('#dnscrypt-proxy-form input[name="server_names"]');
								if (input) {
									// Get all selected rows using data-selected attribute
									var selected = [];
									var rows = serverList.querySelectorAll('.server-row');
									rows.forEach(function(row) {
										if (row.getAttribute('data-selected') === 'true') {
											var name = row.getAttribute('data-name');
											if (name) selected.push(name);
										}
									});
									confirmServerSelection(input,selected,inline);
								}
								if(!inline) ui.hideModal();
							}
						}, i18n('Add to list')),
						textElement('button', {
							type: 'button',
							class: 'btn cbi-button cbi-button-negative',
							click: function() {
								if(inline) document.getElementById('catalog-results').replaceChildren();else ui.hideModal();
							}
						}, i18n('Close'))
					])
				];
                if(inline) selectorNodes.push(textElement('p',{id:'catalog-selection-feedback',role:'status','aria-live':'polite',style:'margin-top:12px;font-weight:bold;overflow-wrap:anywhere;max-height:120px;overflow:auto'},''));
                if(inline) document.getElementById('catalog-results').replaceChildren.apply(document.getElementById('catalog-results'),selectorNodes);
                else ui.showModal(i18n('Available Servers'),selectorNodes);

				// Load servers using fs.exec
				loadResolvers(inline).then(function(result) {
					
					// Parse JSON from stdout
					var servers = result;
					
					if (servers.length === 0) {
						serverList.replaceChildren(textElement('div', { style: 'padding:20px;text-align:center;color:red' }, i18n('Error loading servers')));
						return;
					}
					
					// Sort servers alphabetically
					servers.sort(function(a, b) {
						return a.name.localeCompare(b.name);
					});
					
					// Get current selected servers
					var currentInput = document.querySelector('#dnscrypt-proxy-form input[name="server_names"]');
					var selectedServers = currentInput ? currentInput.value.split(',').map(function(s) { return s.trim(); }).filter(function(s) { return s; }) : [];
					
					var table = textElement('table', {
						class: 'table'
					}, [
						textElement('tr', { class: 'tr cbi-section-table-titles' }, [
							textElement('th', { class: 'th', style: 'width:30px' }, ''),
							textElement('th', { class: 'th' }, i18n('Server Name')),
							textElement('th', { class: 'th', style: 'width:100px' }, i18n('Protocol')),
							textElement('th', { class: 'th' }, i18n('Address'))
						])
					]);
					
					servers.forEach(function(server) {
						var isSelected = selectedServers.indexOf(server.name) >= 0;
						var row = textElement('tr', {
							class: 'tr server-row',
							'data-selected': isSelected ? 'true' : 'false',
							'data-name': server.name,
							style: isSelected ? 'background:#e8f5e9' : ''
						});
						
						var checkbox = textElement('input', {
							type: 'checkbox',
							checked: isSelected ? 'checked' : null,
							change: function(e) {
								e.stopPropagation();
								if (checkbox.checked) {
									row.setAttribute('data-selected', 'true');
									row.style.background = '#e8f5e9';
								} else {
									row.setAttribute('data-selected', 'false');
									row.style.background = '';
								}
							}
						});
						
						row.onclick = function(e) {
							if (e.target !== checkbox) {
								checkbox.checked = !checkbox.checked;
								var event = new Event('change', { bubbles: true });
								checkbox.dispatchEvent(event);
							}
						};
						
						row.appendChild(textElement('td', { class: 'td', style: 'text-align:center' }, [checkbox]));
						row.appendChild(textElement('td', { class: 'td', style: 'font-weight:bold' }, server.name));
						row.appendChild(textElement('td', { class: 'td' }, server.proto || ''));
						row.appendChild(textElement('td', { class: 'td', style: 'font-size:12px;color:#666' }, (server.addrs || []).join(', ')));
						table.appendChild(row);
					});
					
					serverList.innerHTML = '';
					serverList.appendChild(table);
					
				}).catch(function(err) {
					if (serverList) {
						serverList.replaceChildren(textElement('div', { style: 'padding:20px;text-align:center;color:red' }, 
							i18n('Error loading servers') + ': ' + (err.message || JSON.stringify(err))));
					}
				});
		}
		var selectServerButton=textElement('button',{type:'button',class:'btn',click:function(){openServerSelector(false);}},[i18n('Select Server')]);
		
		// Disabled servers selection button
		var selectDisabledServerButton = textElement('button', {
			type: 'button',
			class: 'btn cbi-button cbi-button-action',
			style: 'margin-left:10px',
			click: function() {
				var serverList = createResolverList('server-list-modal-disabled');
				// Use LuCI's showModal
				var closeModal = ui.showModal(i18n('Available Servers'), [
					textElement('p', { class: 'cbi-section-descr' }, i18n('Search by name or address')),
					textElement('input', {
						type: 'text',
						class: 'cbi-input-text',
						style: 'width:100%;margin-bottom:15px',
						placeholder: i18n('Search by name or address'),
						input: function(e) {
							var search = e.target.value.toLowerCase();
							var rows = serverList.querySelectorAll('.server-row');
							rows.forEach(function(row) {
								var text = row.textContent.toLowerCase();
								row.style.display = text.includes(search) ? '' : 'none';
							});
						}
					}),
					serverList,
					textElement('div', { style: 'margin-top:15px;display:flex;justify-content:space-between' }, [
						textElement('button', {
							type: 'button',
							class: 'btn cbi-button cbi-button-save',
							click: function() {
								// Update the input field with selected servers (comma-separated, no spaces)
								var input = document.querySelector('#dnscrypt-proxy-form input[name="disabled_server_names"]');
								if (input) {
									// Get all selected rows using data-selected attribute
									var selected = [];
									var rows = serverList.querySelectorAll('.server-row');
									rows.forEach(function(row) {
										if (row.getAttribute('data-selected') === 'true') {
											var name = row.getAttribute('data-name');
											if (name) selected.push(name);
										}
									});
									confirmServerSelection(input,selected,false);
								}
								ui.hideModal();
							}
						}, i18n('Add to list')),
						textElement('button', {
							type: 'button',
							class: 'btn cbi-button cbi-button-negative',
							click: function() {
								ui.hideModal();
							}
						}, i18n('Close'))
					])
				]);

				// Load servers using fs.exec
				loadResolvers(false).then(function(result) {
					
					// Parse JSON from stdout
					var servers = result;
					
					if (servers.length === 0) {
						serverList.replaceChildren(textElement('div', { style: 'padding:20px;text-align:center;color:red' }, i18n('Error loading servers')));
						return;
					}
					
					// Sort servers alphabetically
					servers.sort(function(a, b) {
						return a.name.localeCompare(b.name);
					});
					
					// Get current selected servers
					var currentInput = document.querySelector('#dnscrypt-proxy-form input[name="disabled_server_names"]');
					var selectedServers = currentInput ? currentInput.value.split(',').map(function(s) { return s.trim(); }).filter(function(s) { return s; }) : [];
					
					var table = textElement('table', {
						class: 'table'
					}, [
						textElement('tr', { class: 'tr cbi-section-table-titles' }, [
							textElement('th', { class: 'th', style: 'width:30px' }, ''),
							textElement('th', { class: 'th' }, i18n('Server Name')),
							textElement('th', { class: 'th', style: 'width:100px' }, i18n('Protocol')),
							textElement('th', { class: 'th' }, i18n('Address'))
						])
					]);
					
					servers.forEach(function(server) {
						var isSelected = selectedServers.indexOf(server.name) >= 0;
						var row = textElement('tr', {
							class: 'tr server-row',
							'data-selected': isSelected ? 'true' : 'false',
							'data-name': server.name,
							style: isSelected ? 'background:#e8f5e9' : ''
						});
						
						var checkbox = textElement('input', {
							type: 'checkbox',
							checked: isSelected ? 'checked' : null,
							change: function(e) {
								e.stopPropagation();
								if (checkbox.checked) {
									row.setAttribute('data-selected', 'true');
									row.style.background = '#e8f5e9';
								} else {
									row.setAttribute('data-selected', 'false');
									row.style.background = '';
								}
							}
						});
						
						row.onclick = function(e) {
							if (e.target !== checkbox) {
								checkbox.checked = !checkbox.checked;
								var event = new Event('change', { bubbles: true });
								checkbox.dispatchEvent(event);
							}
						};
						
						row.appendChild(textElement('td', { class: 'td', style: 'text-align:center' }, [checkbox]));
						row.appendChild(textElement('td', { class: 'td', style: 'font-weight:bold' }, server.name));
						row.appendChild(textElement('td', { class: 'td' }, server.proto || ''));
						row.appendChild(textElement('td', { class: 'td', style: 'font-size:12px;color:#666' }, (server.addrs || []).join(', ')));
						table.appendChild(row);
					});
					
					serverList.innerHTML = '';
					serverList.appendChild(table);
					
				}).catch(function(err) {
					if (serverList) {
						serverList.replaceChildren(textElement('div', { style: 'padding:20px;text-align:center;color:red' }, 
							i18n('Error loading servers') + ': ' + (err.message || JSON.stringify(err))));
					}
				});
			}
		}, [i18n('Select Server')]);
		
		tabContent.general = textElement('div', {}, [
			renderTextField('listen_addresses', config['listen_addresses'], i18n('Listen Addresses'), getFieldDescription('listen_addresses')),
			renderNumberField('max_clients', config['max_clients'], i18n('Max Clients'), getFieldDescription('max_clients')),
			renderTextField('user_name', config['user_name'], i18n('User Name'), getFieldDescription('user_name'), commented['user_name']),
			renderTextField('server_names', config['server_names'], i18n('Server Names'), getFieldDescription('server_names'), commented['server_names'], selectServerButton),
			renderTextField('disabled_server_names', config['disabled_server_names'], i18n('Disabled Servers'), getFieldDescription('disabled_server_names'), commented['disabled_server_names'], selectDisabledServerButton)
		]);
		
		tabContent.servers = textElement('div', {}, [
			renderCheckbox('ipv4_servers', config['ipv4_servers'], i18n('IPv4 Servers'), getFieldDescription('ipv4_servers')),
			renderCheckbox('ipv6_servers', config['ipv6_servers'], i18n('IPv6 Servers'), getFieldDescription('ipv6_servers')),
			renderCheckbox('dnscrypt_servers', config['dnscrypt_servers'], i18n('DNSCrypt Servers'), getFieldDescription('dnscrypt_servers')),
			renderCheckbox('doh_servers', config['doh_servers'], i18n('DoH Servers'), getFieldDescription('doh_servers')),
			renderCheckbox('odoh_servers', config['odoh_servers'], i18n('ODoH Servers'), getFieldDescription('odoh_servers')),
			renderCheckbox('require_dnssec', config['require_dnssec'], i18n('Require DNSSEC'), getFieldDescription('require_dnssec')),
			renderCheckbox('require_nolog', config['require_nolog'], i18n('No Logging'), getFieldDescription('require_nolog')),
			renderCheckbox('require_nofilter', config['require_nofilter'], i18n('No Filtering'), getFieldDescription('require_nofilter'))
		]);
		
		tabContent.connection = textElement('div', {}, [
			renderCheckbox('force_tcp', config['force_tcp'], i18n('Force TCP'), getFieldDescription('force_tcp')),
			renderCheckbox('http3', config['http3'], i18n('Enable HTTP/3'), getFieldDescription('http3')),
			renderCheckbox('http3_probe', config['http3_probe'], i18n('HTTP/3 Probe'), getFieldDescription('http3_probe')),
			renderNumberField('timeout', config['timeout'], i18n('Timeout (ms)'), getFieldDescription('timeout')),
			renderNumberField('keepalive', config['keepalive'], i18n('Keepalive (s)'), getFieldDescription('keepalive')),
			renderTextField('proxy', config['proxy'], i18n('SOCKS Proxy'), getFieldDescription('proxy'), commented['proxy']),
			renderTextField('http_proxy', config['http_proxy'], i18n('HTTP/HTTPS Proxy'), getFieldDescription('http_proxy'), commented['http_proxy']),
			renderTextField('blocked_query_response', config['blocked_query_response'], i18n('Blocked Query Response'), getFieldDescription('blocked_query_response'), commented['blocked_query_response'])
		]);
		
		tabContent.network = textElement('div', {}, [
			renderTextField('bootstrap_resolvers', config['bootstrap_resolvers'], i18n('Bootstrap Resolvers'), getFieldDescription('bootstrap_resolvers')),
			renderCheckbox('ignore_system_dns', config['ignore_system_dns'], i18n('Ignore System DNS'), getFieldDescription('ignore_system_dns')),
			renderNumberField('netprobe_timeout', config['netprobe_timeout'], i18n('Network Probe Timeout (s)'), getFieldDescription('netprobe_timeout')),
			renderTextField('netprobe_address', config['netprobe_address'], i18n('Network Probe Address'), getFieldDescription('netprobe_address')),
			renderCheckbox('offline_mode', config['offline_mode'], i18n('Offline Mode'), getFieldDescription('offline_mode'))
		]);
		
		var lbStrategyValue = config['lb_strategy'];
		if (!lbStrategyValue || !String(lbStrategyValue).trim()) {
			lbStrategyValue = 'wp2';
		}
		tabContent.balancing = textElement('div', {}, [
			renderSelect('lb_strategy', lbStrategyValue, i18n('Load Balancing Strategy'), [
				['wp2', 'wp2'],
				['p2', 'p2'],
				['p3', 'p3'],
				['p4', 'p4'],
				['p5', 'p5'],
				['ph', 'ph'],
				['first', 'first'],
				['random', 'random']
			], getFieldDescription('lb_strategy')),
			renderCheckbox('lb_estimator', config['lb_estimator'], i18n('Load Estimator'), getFieldDescription('lb_estimator')),
			renderCheckbox('enable_hot_reload', config['enable_hot_reload'], i18n('Hot Reload'), getFieldDescription('enable_hot_reload'))
		]);
		
		tabContent.caching = textElement('div', {}, [
			renderCheckbox('cache', config['cache'], i18n('Enable DNS Cache'), getFieldDescription('cache')),
			renderNumberField('cache_size', config['cache_size'], i18n('Cache Size'), getFieldDescription('cache_size')),
			renderNumberField('cache_min_ttl', config['cache_min_ttl'], i18n('Min TTL (s)'), getFieldDescription('cache_min_ttl')),
			renderNumberField('cache_max_ttl', config['cache_max_ttl'], i18n('Max TTL (s)'), getFieldDescription('cache_max_ttl')),
			renderNumberField('cache_neg_min_ttl', config['cache_neg_min_ttl'], i18n('Min Negative Cache TTL (s)'), getFieldDescription('cache_neg_min_ttl')),
			renderNumberField('cache_neg_max_ttl', config['cache_neg_max_ttl'], i18n('Max Negative Cache TTL (s)'), getFieldDescription('cache_neg_max_ttl'))
		]);
		
		tabContent.filters = textElement('div', {}, [
			renderCheckbox('block_ipv6', config['block_ipv6'], i18n('Block IPv6'), getFieldDescription('block_ipv6')),
			renderCheckbox('block_unqualified', config['block_unqualified'], i18n('Block Unqualified'), getFieldDescription('block_unqualified')),
			renderCheckbox('block_undelegated', config['block_undelegated'], i18n('Block Undelegated'), getFieldDescription('block_undelegated')),
			renderNumberField('reject_ttl', config['reject_ttl'], i18n('Reject TTL (s)'), getFieldDescription('reject_ttl'))
		]);
		
		tabContent.certs = textElement('div', {}, [
			renderNumberField('cert_refresh_delay', config['cert_refresh_delay'], i18n('Certificate Refresh (min)'), getFieldDescription('cert_refresh_delay')),
			renderCheckbox('cert_ignore_timestamp', config['cert_ignore_timestamp'], i18n('Ignore Certificate Timestamp'), getFieldDescription('cert_ignore_timestamp')),
			renderCheckbox('dnscrypt_ephemeral_keys', config['dnscrypt_ephemeral_keys'], i18n('DNSCrypt Ephemeral Keys'), getFieldDescription('dnscrypt_ephemeral_keys')),
			renderCheckbox('tls_disable_session_tickets', config['tls_disable_session_tickets'], i18n('Disable TLS Sessions'), getFieldDescription('tls_disable_session_tickets'))
		]);
		
		var loggingEnabled = !!config.log_file;
		var logFileLatest = config['log_file_latest'];
		if (logFileLatest === undefined || logFileLatest === null) {
			logFileLatest = true;
		}
		
		var logFilePath = config['log_file'];
		if (!logFilePath && loggingEnabled) {
			logFilePath = 'dnscrypt-proxy.log';
		}
		var fullLogPath = logFilePath ? (logFilePath.startsWith('/') ? logFilePath : CONFIG_FILE.replace(/[^/]+$/, '') + logFilePath) : '';
		
		tabContent.logging = textElement('div', {}, [
			renderCheckbox('enable_logging', loggingEnabled, i18n('Enable Logging'), getFieldDescription('enable_logging')),
			renderSelect('log_level', config['log_level'], i18n('Log Level'), [
				['0', '0 - Very Verbose'],
				['1', '1 - Verbose'],
				['2', '2 - Notice'],
				['3', '3 - Warning'],
				['4', '4 - Error'],
				['5', '5 - Critical'],
				['6', '6 - Fatal Only']
			], getFieldDescription('log_level')),
			renderTextField('log_file', config['log_file'], i18n('Log File'), getFieldDescription('log_file')),
			renderCheckbox('log_file_latest', logFileLatest, i18n('Latest Log Only'), getFieldDescription('log_file_latest')),
			renderCheckbox('use_syslog', config['use_syslog'], i18n('Use Syslog'), getFieldDescription('use_syslog')),
			renderNumberField('log_files_max_size', config['log_files_max_size'], i18n('Max Log Size (MB)'), getFieldDescription('log_files_max_size')),
			renderNumberField('log_files_max_age', config['log_files_max_age'], i18n('Max Log Age (days)'), getFieldDescription('log_files_max_age')),
			renderNumberField('log_files_max_backups', config['log_files_max_backups'], i18n('Max Backups'), getFieldDescription('log_files_max_backups')),
			
			loggingEnabled && fullLogPath ? textElement('div', { class: 'cbi-section', style: 'margin-top:20px' }, [
				textElement('h4', {}, i18n('Log Viewer')),
				textElement('div', { class: 'cbi-section-descr' }, i18n('File:') + ' ' + fullLogPath),
				textElement('button', {
					id: 'btn_refresh_log',
					type: 'button',
					class: 'btn cbi-button cbi-button-action',
					style: 'margin-bottom:10px',
					click: function(e) {
						e.preventDefault();
						var container = document.getElementById('log-view-content');
						if (container) {
							container.querySelector('pre').textContent = i18n('Loading...');
						}
						var callFileRead = rpc.declare({
							object: 'file',
							method: 'read',
							params: ['path']
						});
						callFileRead(fullLogPath).then(function(data) {
							var text = '';
							if (data) {
								if (typeof data === 'string') {
									text = data;
								} else if (data.data) {
									text = data.data;
								} else if (data.content) {
									text = data.content;
								} else {
									text = JSON.stringify(data);
								}
							}
							if (container) {
								container.querySelector('pre').textContent = text || '(empty)';
							}
						}).catch(function(e) {
							if (container) {
								container.querySelector('pre').textContent = i18n('Error') + ': ' + (e.message || JSON.stringify(e));
							}
						});
					}
				}, [i18n('Refresh')]),
				textElement('div', { 
					id: 'log-view-content',
					style: 'max-height:300px;overflow-y:auto'
				}, [
					textElement('pre', { style: 'margin:0;white-space:pre-wrap;word-wrap:break-word' }, i18n('Press "Refresh" to load logs'))
				])
			]) : null
		]);
		
		tabContent.config_view = textElement('div', { id: 'config-view-content' }, [
			textElement('div', { class: 'cbi-section' }, [
				textElement('div', { class: 'cbi-section-descr' }, [
					CONFIG_FILE
				]),
				textElement('div', { style: 'margin-bottom:10px' }, [
					textElement('button', {
						id: 'btn_refresh_config',
						class: 'btn cbi-button cbi-button-action',
						style: 'margin-right:10px',
						type: 'button',
						click: function(e) {
							e.preventDefault();
							var container = document.getElementById('config-view-content');
							var textarea = container.querySelector('textarea');
							if (textarea) {
								if (textarea.value !== loadedConfig && !window.confirm(i18n('Discard unsaved changes?'))) return;
							}
							fs.read(CONFIG_FILE).then(function(content) {
								var container = document.getElementById('config-view-content');
								var textarea = container.querySelector('textarea');
								if (textarea) {
									configUndo.reset(content); loadedConfig=content; self.configContent=content;
								}
							}).catch(function(e) {
								var container = document.getElementById('config-view-content');
								var textarea = container.querySelector('textarea');
								if (textarea) {
									editorError(e);
								}
							});
						}
					}, [i18n('Refresh')]),
					textElement('button', {
						id: 'btn_save_config',
						class: 'btn cbi-button cbi-button-save',
						type: 'button',
						click: function(e) {
							e.preventDefault();
							var container = document.getElementById('config-view-content');
							var textarea = container.querySelector('textarea');
							if (textarea) {
								var fields = snapshotFields(document.getElementById('dnscrypt-proxy-form'));
								if ((Object.keys(fields).some(function(key) { return fields[key] !== originalFields[key]; }) || activeFileEditors.some(function(editor){return editor.dirty();})) && !window.confirm(i18n('Discard unsaved changes?'))) return;
								var content = textarea.value;
								writeConfig(content).then(function() {
									window.location.reload();
									ui.addNotification(null, textElement('p', i18n('Configuration saved. Restart service to apply changes.')), 'info');
								}).catch(function(e) {
									ui.addNotification(null, textElement('p', i18n('Error') + ': ' + e.message), 'error');
								});
							}
						}
					}, [i18n('Save')])
				]),
				textElement('textarea', {
					id: 'config-textarea',
					class: 'lua-cbi-terminal',
					style: 'width:100%;max-width:100%;min-height:400px;font-family:monospace;font-size:13px;padding:10px;box-sizing:border-box;white-space:pre;overflow:auto',
					spellcheck: false
				}, this.configContent)
			])
		]);
		
        var networkSettings=tabContent.network;
        tabContent.network=textElement('div',{},[
            textElement('h4',{},i18n('Connection')),tabContent.connection,
            textElement('h4',{},i18n('Network')),networkSettings
        ]);
        var sourceRows=[];
        loadedConfig.split('\n').forEach(function(line){
            var header=line.match(/^\s*\[(sources\.[^\]]+)\]\s*(?:#.*)?$/);
            if(!header)return;
            var section=header[1], cache=sectionValue(loadedConfig,section,'cache_file');
            if(!cache)return;
            var delay=sectionValue(loadedConfig,section,'refresh_delay');
            var absolute=cache.charAt(0)==='/'?cache:CONFIG_FILE.replace(/[^/]+$/,'')+cache;
            sourceRows.push(textElement('tr',{},[
                textElement('td',{},section.slice(8).replace(/^['"]|['"]$/g,'')),
                textElement('td',{style:'overflow-wrap:anywhere'},absolute),
                textElement('td',{},delay==null?editorLabel('Default','По умолчанию'):String(delay)+' h')
            ]));
        });
        tabContent.catalog=textElement('div',{},[
            textElement('p',{},editorLabel('public-resolvers.md is a cached resolver catalog, not a blocking list. DNSCrypt downloads and verifies source updates when their refresh interval expires.','public-resolvers.md — кеш каталога DNS-серверов, а не список блокировки. DNSCrypt загружает и проверяет обновления источников по истечении интервала обновления.')),
            textElement('table',{class:'table'},[textElement('tr',{},[
                textElement('th',{},editorLabel('Source','Источник')),textElement('th',{},editorLabel('Cached catalog','Файл каталога')),textElement('th',{},editorLabel('Refresh interval','Интервал обновления'))
            ])].concat(sourceRows)),
            sourceRows.length?null:textElement('p',{},editorLabel('No catalog sources configured. Custom static resolvers are available in Servers.','Источники каталога не настроены. Кастомные DNS доступны во вкладке Серверы.')),
            textElement('p',{},editorLabel('Reload and choose reads the catalog through DNSCrypt including servers excluded by the saved protocol/privacy filters. It refreshes expired sources, without forcing a fresh download or restarting DNS. Choices go into General → Server Names; save settings to keep them and ensure the chosen protocol is enabled in Servers.','Перезагрузить список и выбрать — прочитать каталог через DNSCrypt включая серверы, исключённые сохранёнными фильтрами протоколов и приватности. Просроченные источники обновляются; принудительной загрузки и перезапуска DNS нет. Выбор попадает в Основные → Имена серверов; сохраните настройки и убедитесь, что протокол выбранного DNS включён во вкладке Серверы.')),
            textElement('button',{type:'button',class:'btn',id:'catalog-select',click:function(){openServerSelector(true);}},editorLabel('Load available servers','Показать доступные DNS-серверы')),
            textElement('div',{id:'catalog-results',style:'margin-top:16px'})
        ].filter(function(node){return node!==null;}));
        tabContent.servers.appendChild(staticServersPanel());
        tabContent.filters.appendChild(textElement('details',{},[
            textElement('summary',{style:'cursor:pointer;font-weight:bold'},editorLabel('Blocklists and exceptions','Блок-листы и исключения')),
            ruleEditorPanel(['blocked_names','blocked_ips','allowed_names','allowed_ips'])
        ]));
        tabContent.rules=ruleEditorPanel(['forwarding','cloaking']);
        tabContent.advanced=textElement('div',{},['balancing','caching','certs'].map(function(id){
            return textElement('details',{id:'advanced-'+id,style:'margin-bottom:16px'},[
                textElement('summary',{style:'cursor:pointer;font-weight:bold'},i18n({connection:'Connection',network:'Network',balancing:'Load Balancing',caching:'Caching',certs:'Certificates'}[id])),tabContent[id]
            ]);
        }));
        tabContent.advanced.appendChild(textElement('details',{},[textElement('summary',{style:'cursor:pointer;font-weight:bold'},'Captive portals'),ruleEditorPanel(['captive'])]));
        var configArea=tabContent.config_view.querySelector('textarea');
        var configUndo=historyEditor(configArea,function(){return CONFIG_FILE;},this.configContent);
        configArea.parentNode.insertBefore(configUndo.toolbar,configArea);

		// Build tabs
		var tabHeaders = textElement('ul', { class: 'cbi-tabmenu' });
		var tabBodies = [];
		
		for (var i = 0; i < tabs.length; i++) {
			var tab = tabs[i];
			var isActive = (i === 0);
			
			var tabHeader = textElement('li', { 
				class: isActive ? 'cbi-tab cbi-tab-selected' : 'cbi-tab-disabled',
				id: 'tab-' + tab.id,
				'data-tab': tab.id
			});
			tabHeader.appendChild(textElement('a', { href: '#' + tab.id }, tab.label));
			tabHeaders.appendChild(tabHeader);
			
			var tabBody = textElement('div', { 
				id: 'panel-' + tab.id,
				'data-tab': tab.id,
				style: isActive ? 'display:block' : 'display:none'
			}, [
				textElement('div', { class: 'cbi-section' }, [
					textElement('h3', {}, tab.label),
					tabContent[tab.id]
				])
			]);
			tabBodies.push(tabBody);
		}
		
		// Current servers section
		var serversSection = textElement('div', { id: 'current_servers', style: 'margin-top:20px' }, [
			textElement('h4', { style: 'margin:5px 0;font-weight:bold' }, i18n('Loading...'))
		]);
		
		var selector = textElement('select', {
			id: 'instance-selector',
			change: function(event) {
				var target = event.target.value;
				var fields = snapshotFields(form);
				var dirty = Object.keys(fields).some(function(key) { return fields[key] !== originalFields[key]; });
				var raw = document.getElementById('config-textarea');
				dirty = dirty || (raw && raw.value !== loadedConfig);
				if ((dirty || activeFileEditors.some(function(editor){return editor.dirty();})) && !window.confirm(i18n('Discard unsaved changes?'))) {
					event.target.value = selectedInstance.id;
					return;
				}
				var url = new URL(window.location.href);
				url.searchParams.set('instance', target);
				window.location.href = url.href;
			}
		}, allInstances.map(function(row) {
			return textElement('option', { value: row.id, selected: row.id === selectedInstance.id ? 'selected' : null }, row.service + ' / ' + row.instance);
		}));
		var instanceRows = allInstances.map(function(row) {
			return textElement('tr', {}, [textElement('td', { style: 'text-align: left; vertical-align: top' }, row.service + ' / ' + row.instance),
				textElement('td', { id: 'instance-status-' + row.id, style: 'text-align: left; vertical-align: top' }, row.running ? i18n('RUNNING') : i18n('NOT RUNNING')),
				textElement('td', { id: 'instance-autostart-' + row.id, style: 'text-align: left; vertical-align: top' }, autostartLabel(row.autostart)),
				textElement('td', { id: 'instance-listen-' + row.id, style: 'text-align: left; vertical-align: top' }, formatListenAddresses(row.listenAddresses)),
				textElement('td', { style: 'text-align: left; vertical-align: top' }, row.config)]);
		});
		var instancePanel = textElement('div', { class: 'cbi-section' }, [
			textElement('h3', {}, i18n('Instances')), selector,
			textElement('p', {}, i18n('Settings and actions apply to the selected instance.')),
			textElement('div', { style: 'overflow-x: auto' }, [textElement('table', { class: 'table', id: 'instance-overview' }, [textElement('tr', {},
				['Instance', 'Service Status', editorLabel('Autostart', 'Автозапуск'), 'Listen Addresses', 'Configuration'].map(function(label) {
					return textElement('th', { style: 'text-align: left; vertical-align: top' }, i18n(label));
				}))].concat(instanceRows))]),
			selectedInstance.shared ? textElement('p', {}, i18n('This service controls multiple instances. Use SSH for service actions.')) : null
		].filter(function(child) { return child !== null; }));

		// Main form
		var form = textElement('form', { 
			id: 'dnscrypt-proxy-form',
			submit: ui.createHandlerFn(this, 'handleSave')
		}, [
			textElement('h2', {}, 'DNSCrypt-Proxy 2 Forge'),
            textElement('p',{id:'forge-version'},[editorLabel('Version: ','Версия: '),'1.3-r9 · ',textElement('a',{href:'https://github.com/numbereleven-a/luci-app-dnscrypt-proxy2_forge',target:'_blank',rel:'noopener noreferrer'},'GitHub')]),
			instancePanel,
			statusSection,
			controlSection,
			autostartSection,
			textElement('div', { class: 'cbi-section' }, [
				textElement('h3', {}, i18n('Operation output')),
				textElement('p', {}, i18n('Startup messages and resolver latency appear here when reported by DNSCrypt.')),
				textElement('pre', { id: 'operation-output', role: 'log', 'aria-live': 'polite', style: 'white-space:pre-wrap;max-height:320px;overflow:auto' }, i18n('No operation has been performed yet.'))
			]),
			serversSection,
			textElement('br'),
			tabHeaders,
			textElement('div', { class: 'cbi-section' }, tabBodies)
		]);
		
		// Tab switching
		(function() {
			var tabList = tabHeaders.querySelectorAll('li');
			tabList.forEach(function(li) {
				li.style.cursor = 'pointer';
				li.onclick = function(e) {
					e.preventDefault();
					var tabId = li.getAttribute('data-tab');
					
					tabList.forEach(function(t) {
						t.className = 'cbi-tab-disabled';
					});
					li.className = 'cbi-tab cbi-tab-selected';
					
					var panels = document.querySelectorAll('#dnscrypt-proxy-form [data-tab]');
					panels.forEach(function(p) {
						if (p.getAttribute('data-tab') === tabId && p.id.startsWith('panel-')) {
							p.style.display = 'block';
						} else if (p.id.startsWith('panel-')) {
							p.style.display = 'none';
						}
					});
				};
			});
		})();
		
		// Polling for status and servers
		setTimeout(function() {
			poll.add(function() {
				callServiceList().then(function(services) {
					allInstances.forEach(function(row) {
						var instance = ((services[row.service] || {}).instances || {})[row.instance];
						row.running = !!(instance && instance.running);
						row.pid = instance && instance.pid || null;
						var cell = document.getElementById('instance-status-' + row.id);
						if (cell) cell.textContent = row.running ? i18n('RUNNING') : i18n('NOT RUNNING');
					});
					var running = selectedInstance.running;
					var el = document.getElementById('service_status');
					if (el) {
						el.innerHTML = '';
						el.appendChild(running ? 
							textElement('div', { 
								style: 'display:inline-flex;align-items:center;padding:2px 10px;background:#4caf50;color:#fff;border-radius:12px;font-size:12px;font-weight:bold'
							}, [
								textElement('span', { 
									style: 'width:6px;height:6px;background:#fff;border-radius:50%;margin-right:6px'
								}),
								i18n('RUNNING')
							]) :
							textElement('div', { 
								style: 'display:inline-flex;align-items:center;padding:2px 10px;background:#f44336;color:#fff;border-radius:12px;font-size:12px;font-weight:bold'
							}, [
								textElement('span', { 
									style: 'width:6px;height:6px;background:#fff;border-radius:50%;margin-right:6px'
								}),
								i18n('NOT RUNNING')
							])
						);
					}
					var startBtn = document.getElementById('btn_start');
					var stopBtn = document.getElementById('btn_stop');
					if (startBtn) startBtn.disabled = actionBusy || selectedInstance.shared || running;
					if (stopBtn) stopBtn.disabled = actionBusy || selectedInstance.shared || !running;
				});
				
				getCurrentServers().then(function(servers) {
					var el = document.getElementById('current_servers');
					if (el) {
						if (servers && servers.length > 0) {
							el.innerHTML = '';
							el.appendChild(textElement('h4', { style: 'margin:5px 0;font-weight:bold' }, i18n('CURRENT SERVER') + ':'));
							servers.forEach(function(server) {
								el.appendChild(textElement('div', { style: 'margin-left:10px;margin-top:5px' }, '• ' + server));
							});
						} else {
							el.innerHTML = '';
							el.appendChild(textElement('h4', { style: 'margin:5px 0;font-weight:bold' }, i18n('SERVERS NOT DETERMINED')));
						}
					}
				}).catch(function(e) {
					var el = document.getElementById('current_servers');
					if (el) {
						el.innerHTML = '';
						el.appendChild(textElement('h4', { style: 'margin:5px 0;font-weight:bold' }, i18n('ERROR GETTING SERVERS')));
					}
				});
			}, 10);
		}, 1000);
		
		originalFields = snapshotFields(form);
		return form;
	}
});
