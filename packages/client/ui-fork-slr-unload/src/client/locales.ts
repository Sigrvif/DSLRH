/** Localized copy for the model-unload options in the SLR Runtime provider
 * card, registered under the `forkSlrUnload` namespace: zh, en, ja, es, fr,
 * de, ru, pt. */

export const en = {
  'slrUnload.title': 'Unload the model for heavy commands',
  'slrUnload.description': 'While a foreground command runs, SLR Runtime frees the model\'s memory when it is about to run out, and up front for GPU-using commands. The model reloads on the next request. A shell command can also ask for it directly with unload_model — see the toggle below.',
  'slrUnload.gpu.title': 'GPU-using commands',
  'slrUnload.gpu.description': 'One marker per line, matched inside the command text, case-insensitive. A matching command unloads the model before it starts; watchers, servers, and dev starts are skipped.',
  'slrUnload.gpu.restore': 'Restore defaults',
  'slrUnload.flag.title': 'Offer the unload flag',
  'slrUnload.flag.description': 'The models below may set unload_model on a shell command to ask for the unload up front. Leave off for small models that would set it everywhere.',
  'slrUnload.models.title': 'Models that see the flag',
  'slrUnload.models.none': 'No models configured for this provider yet.',
  'slrUnload.advanced': 'Advanced',
  'slrUnload.reserve.label': 'Reserve (MB)',
  'slrUnload.reserve.hint': 'The watcher fires when free memory reaches this floor, or is about to within the horizon.',
  'slrUnload.horizon.label': 'Horizon (ms)',
  'slrUnload.error': 'The preference was not saved. Try again.',
} as const

/** Model-unload locale keys. */
export type ForkSlrUnloadKey = keyof typeof en

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The model-unload options' copy. */
    'forkSlrUnload': ForkSlrUnloadKey
  }
}

/** Chinese copy. */
export const zh: Record<ForkSlrUnloadKey, string> = {
  'slrUnload.title': '重命令时卸载模型',
  'slrUnload.description': '前台命令运行期间，若内存即将耗尽，SLR Runtime 会释放模型占用的内存；对使用 GPU 的命令则提前释放。模型在下一次请求时重新加载。模型也可以通过 shell 命令的 unload_model 直接要求卸载——见下方开关。',
  'slrUnload.gpu.title': '使用 GPU 的命令',
  'slrUnload.gpu.description': '每行一个标记，按子串匹配命令文本，不区分大小写。匹配的命令会在启动前卸载模型；监视器、服务器和 dev 启动会被跳过。',
  'slrUnload.gpu.restore': '恢复默认',
  'slrUnload.flag.title': '提供卸载标记',
  'slrUnload.flag.description': '下列模型可以在 shell 命令上设置 unload_model，要求提前卸载。对到处都会设置它的小模型请保持关闭。',
  'slrUnload.models.title': '可见卸载标记的模型',
  'slrUnload.models.none': '此提供方尚未配置任何模型。',
  'slrUnload.advanced': '高级',
  'slrUnload.reserve.label': '预留内存 (MB)',
  'slrUnload.reserve.hint': '当空闲内存触及该下限，或按当前速度将在视野期内触及该下限时，监视器触发。',
  'slrUnload.horizon.label': '视野期 (ms)',
  'slrUnload.error': '偏好未被保存，请重试。',
}

/** Japanese copy, checked against the English keys. */
export const ja = {
  'slrUnload.title': '重いコマンドでモデルを解放',
  'slrUnload.description': 'フォアグラウンドコマンドの実行中、メモリが足りなくなりそうだと SLR Runtime が判断するとモデルのメモリを解放します。GPU を使うコマンドでは事前に解放します。モデルは次のリクエストで再読み込みされます。モデル自身が unload_model で要求することもできます——下の設定を参照。',
  'slrUnload.gpu.title': 'GPU を使うコマンド',
  'slrUnload.gpu.description': '1 行に 1 つずつ、コマンドテキスト内の部分一致（大文字小文字を区別しない）。一致したコマンドは開始前にモデルを解放します。監視系・サーバー・dev 起動は対象外です。',
  'slrUnload.gpu.restore': '既定に戻す',
  'slrUnload.flag.title': '解放フラグを提示',
  'slrUnload.flag.description': '以下のモデルは shell コマンドに unload_model を付けて事前解放を要求できます。どこにでも付けてしまう小さなモデルではオフのままにしてください。',
  'slrUnload.models.title': 'フラグが見えるモデル',
  'slrUnload.models.none': 'このプロバイダにはまだモデルが設定されていません。',
  'slrUnload.advanced': '詳細',
  'slrUnload.reserve.label': '予約メモリ (MB)',
  'slrUnload.reserve.hint': '空きメモリがこの下限に達したとき、または現在の速度で視野内で達するときに監視が発火します。',
  'slrUnload.horizon.label': '視野 (ms)',
  'slrUnload.error': '設定を保存できませんでした。もう一度お試しください。',
} satisfies Record<ForkSlrUnloadKey, string>

/** Spanish copy. */
export const es = {
  'slrUnload.title': 'Descargar el modelo para comandos pesados',
  'slrUnload.description': 'Mientras se ejecuta un comando en primer plano, SLR Runtime libera la memoria del modelo cuando está por agotarse, y de antemano para los comandos que usan la GPU. El modelo se recarga en la siguiente petición. Un comando de shell también puede solicitarlo con unload_model; vea el interruptor de abajo.',
  'slrUnload.gpu.title': 'Comandos que usan la GPU',
  'slrUnload.gpu.description': 'Un marcador por línea, coincidencia de subcadena dentro del texto del comando, sin distinguir mayúsculas. Un comando coincidente descarga el modelo antes de iniciarse; los vigilantes, servidores y arranques de desarrollo se omiten.',
  'slrUnload.gpu.restore': 'Restaurar valores',
  'slrUnload.flag.title': 'Ofrecer la señal de descarga',
  'slrUnload.flag.description': 'Los modelos siguientes pueden fijar unload_model en un comando de shell para pedir la descarga anticipada. Déjelo apagado para modelos pequeños que la fijarían en todas partes.',
  'slrUnload.models.title': 'Modelos que ven la señal',
  'slrUnload.models.none': 'Este proveedor aún no tiene modelos configurados.',
  'slrUnload.advanced': 'Avanzado',
  'slrUnload.reserve.label': 'Reserva (MB)',
  'slrUnload.reserve.hint': 'El vigilante se activa cuando la memoria libre llega a este suelo, o está a punto de llegar dentro del horizonte.',
  'slrUnload.horizon.label': 'Horizonte (ms)',
  'slrUnload.error': 'La preferencia no se guardó. Inténtelo de nuevo.',
} satisfies Record<ForkSlrUnloadKey, string>

/** French copy. */
export const fr = {
  'slrUnload.title': 'Décharger le modèle pour les commandes lourdes',
  'slrUnload.description': 'Pendant l\'exécution d\'une commande au premier plan, SLR Runtime libère la mémoire du modèle lorsqu\'elle approche de la saturation, et à l\'avance pour les commandes qui utilisent le GPU. Le modèle se recharge à la requête suivante. Une commande shell peut aussi le demander avec unload_model — voir l\'interrupteur ci-dessous.',
  'slrUnload.gpu.title': 'Commandes utilisant le GPU',
  'slrUnload.gpu.description': 'Un marqueur par ligne, correspondance de sous-chaîne dans le texte de la commande, sans casse. Une commande correspondante décharge le modèle avant de démarrer ; les observateurs, serveurs et lancements de dev sont ignorés.',
  'slrUnload.gpu.restore': 'Rétablir les valeurs',
  'slrUnload.flag.title': 'Proposer le drapeau de déchargement',
  'slrUnload.flag.description': 'Les modèles ci-dessous peuvent poser unload_model sur une commande shell pour demander le déchargement immédiat. Laissez désactivé pour les petits modèles qui le poseraient partout.',
  'slrUnload.models.title': 'Modèles qui voient le drapeau',
  'slrUnload.models.none': 'Aucun modèle n\'est encore configuré pour ce fournisseur.',
  'slrUnload.advanced': 'Avancé',
  'slrUnload.reserve.label': 'Réserve (Mo)',
  'slrUnload.reserve.hint': 'L\'observateur se déclenche quand la mémoire libre atteint ce plancher, ou s\'apprête à l\'atteindre dans l\'horizon.',
  'slrUnload.horizon.label': 'Horizon (ms)',
  'slrUnload.error': 'La préférence n\'a pas été enregistrée. Réessayez.',
} satisfies Record<ForkSlrUnloadKey, string>

/** German copy. */
export const de = {
  'slrUnload.title': 'Modell bei schweren Befehlen entladen',
  'slrUnload.description': 'Während ein Vordergrund-Befehl läuft, gibt SLR Runtime den Speicher des Modells frei, wenn er zur Neige geht — und bei GPU-nutzenden Befehlen vorab. Das Modell lädt mit der nächsten Anfrage neu. Ein Shell-Befehl kann es auch direkt mit unload_model anfordern; siehe den Schalter unten.',
  'slrUnload.gpu.title': 'GPU-nutzende Befehle',
  'slrUnload.gpu.description': 'Ein Merkmal pro Zeile, Teilzeichenketten-Match im Befehlstext, ohne Groß-/Kleinschreibung. Ein passender Befehl entlädt das Modell vor dem Start; Watcher, Server und dev-Starts werden übersprungen.',
  'slrUnload.gpu.restore': 'Standard wiederherstellen',
  'slrUnload.flag.title': 'Entlade-Kennzeichen anbieten',
  'slrUnload.flag.description': 'Die folgenden Modelle dürfen unload_model an einen Shell-Befehl setzen, um die Entladung vorab anzufordern. Bei kleinen Modellen, die es überall setzen würden, ausgeschaltet lassen.',
  'slrUnload.models.title': 'Modelle, die das Kennzeichen sehen',
  'slrUnload.models.none': 'Für diesen Anbieter sind noch keine Modelle konfiguriert.',
  'slrUnload.advanced': 'Erweitert',
  'slrUnload.reserve.label': 'Reserve (MB)',
  'slrUnload.reserve.hint': 'Der Wächter löst aus, wenn der freie Speicher diese Untergrenze erreicht — oder sie im Horizont erreichen wird.',
  'slrUnload.horizon.label': 'Horizont (ms)',
  'slrUnload.error': 'Die Einstellung wurde nicht gespeichert. Bitte erneut versuchen.',
} satisfies Record<ForkSlrUnloadKey, string>

/** Russian copy. */
export const ru = {
  'slrUnload.title': 'Выгружать модель для тяжёлых команд',
  'slrUnload.description': 'Пока выполняется обычная команда, SLR Runtime освобождает память модели, когда она вот-вот кончится, и заранее — для команд, использующих GPU. Модель перезагружается при следующем запросе. Команда оболочки может и сама попросить это через unload_model — см. переключатель ниже.',
  'slrUnload.gpu.title': 'Команды, использующие GPU',
  'slrUnload.gpu.description': 'По одному признаку в строке, поиск подстроки в тексте команды без учёта регистра. Совпавшая команда выгружает модель до запуска; наблюдатели, серверы и dev-запуски пропускаются.',
  'slrUnload.gpu.restore': 'Вернуть значения по умолчанию',
  'slrUnload.flag.title': 'Предлагать признак выгрузки',
  'slrUnload.flag.description': 'Перечисленные модели могут ставить unload_model в команде оболочки, чтобы попросить выгрузку заранее. Для маленьких моделей, которые будут ставить её везде, оставьте выключенным.',
  'slrUnload.models.title': 'Модели, которым виден признак',
  'slrUnload.models.none': 'Для этого провайдера модели ещё не настроены.',
  'slrUnload.advanced': 'Дополнительно',
  'slrUnload.reserve.label': 'Резерв (МБ)',
  'slrUnload.reserve.hint': 'Наблюдатель срабатывает, когда свободная память достигает этого порога — или достигнет его в пределах горизонта.',
  'slrUnload.horizon.label': 'Горизонт (мс)',
  'slrUnload.error': 'Настройку не удалось сохранить. Попробуйте снова.',
} satisfies Record<ForkSlrUnloadKey, string>

/** Portuguese copy. */
export const pt = {
  'slrUnload.title': 'Descarregar o modelo para comandos pesados',
  'slrUnload.description': 'Enquanto um comando em primeiro plano é executado, o SLR Runtime libera a memória do modelo quando ela está prestes a se esgotar, e de antemão para comandos que usam a GPU. O modelo recarrega na próxima requisição. Um comando de shell também pode pedir isso com unload_model; veja o interruptor abaixo.',
  'slrUnload.gpu.title': 'Comandos que usam a GPU',
  'slrUnload.gpu.description': 'Um marcador por linha, correspondência de substring no texto do comando, sem diferenciar maiúsculas. Um comando correspondente descarrega o modelo antes de iniciar; watchers, servidores e inícios de dev são ignorados.',
  'slrUnload.gpu.restore': 'Restaurar padrões',
  'slrUnload.flag.title': 'Oferecer a marca de descarregamento',
  'slrUnload.flag.description': 'Os modelos abaixo podem definir unload_model em um comando de shell para pedir o descarregamento antecipado. Deixe desligado para modelos pequenos que a definariam em tudo.',
  'slrUnload.models.title': 'Modelos que veem a marca',
  'slrUnload.models.none': 'Ainda não há modelos configurados para este provedor.',
  'slrUnload.advanced': 'Avançado',
  'slrUnload.reserve.label': 'Reserva (MB)',
  'slrUnload.reserve.hint': 'O vigia dispara quando a memória livre chega a este piso, ou está prestes a chegar nele dentro do horizonte.',
  'slrUnload.horizon.label': 'Horizonte (ms)',
  'slrUnload.error': 'A preferência não foi salva. Tente novamente.',
} satisfies Record<ForkSlrUnloadKey, string>
