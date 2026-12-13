/** The Apps panel's copy, in the eight languages the client ships. */
import type {} from '@deepseek-ai/dsh-client-ui-slots'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    sidebarApps: keyof typeof zh
  }
}

/** Simplified Chinese copy. */
export const zh = {
  'type.label': '应用',
  'guide.title': '查看应用',
  'guide.description': '查看并介入模型运行的程序与网页。',
  'empty.title': '没有正在运行的内容',
  'empty.body': '模型启动程序或打开网页时，会显示在这里。它做的任何事都不会夺走你的焦点——是否转到前台由你自己决定。',
  'unavailable': '此系统无法运行图形程序。',
  'log.title': '模型做了什么',
  'log.failed': '失败',
  'target.stop': '停止',
  'target.takeOver': '接管',
  'target.handBack': '交还',
  'target.showTab': '显示标签页',
  'live.offline': '实时画面正在重新连接…',
}

/** English copy. */
export const en: typeof zh = {
  'type.label': 'Apps',
  'guide.title': 'Watch apps',
  'guide.description': 'See and step in on the programs and pages the model runs.',
  'empty.title': 'Nothing is running',
  'empty.body': 'When the model starts a program or opens a page, it shows up here. Nothing it does can take your focus — you bring something forward yourself.',
  'unavailable': 'Running programs is not available on this system.',
  'log.title': 'What the model did',
  'log.failed': 'failed',
  'target.stop': 'Stop',
  'target.takeOver': 'Take over',
  'target.handBack': 'Hand back',
  'target.showTab': 'Show tab',
  'live.offline': 'The live view is reconnecting…',
}

/** Japanese copy. */
export const ja: typeof en = {
  'type.label': 'アプリ',
  'guide.title': 'アプリをWatch',
  'guide.description': 'モデルが実行するプログラムとページを見て、介入する。',
  'empty.title': '何も実行されていません',
  'empty.body': 'モデルがプログラムを起動したりページを開いたりすると、ここに表示されます。モデルの操作がフォーカスを奪うことはありません。前に出すのはあなた自身です。',
  'unavailable': 'このシステムではグラフィックプログラムを実行できません。',
  'log.title': 'モデルの操作',
  'log.failed': '失敗',
  'target.stop': '停止',
  'target.takeOver': '引き取る',
  'target.handBack': '返す',
  'target.showTab': 'タブを表示',
  'live.offline': 'ライブビューを再接続しています…',
}

/** Spanish copy. */
export const es: typeof en = {
  'type.label': 'Aplicaciones',
  'guide.title': 'Ver aplicaciones',
  'guide.description': 'Ver e intervenir en los programas y páginas que ejecuta el modelo.',
  'empty.title': 'Nada está en ejecución',
  'empty.body': 'Cuando el modelo inicia un programa o abre una página, aparece aquí. Nada de lo que hace puede robar tu foco: tú decides cuándo traerlo al frente.',
  'unavailable': 'Ejecutar programas gráficos no está disponible en este sistema.',
  'log.title': 'Lo que hizo el modelo',
  'log.failed': 'falló',
  'target.stop': 'Detener',
  'target.takeOver': 'Tomar el control',
  'target.handBack': 'Devolver',
  'target.showTab': 'Mostrar pestaña',
  'live.offline': 'La vista en vivo se está reconectando…',
}

/** French copy. */
export const fr: typeof en = {
  'type.label': 'Applications',
  'guide.title': 'Suivre les applications',
  'guide.description': 'Voir et intervenir sur les programmes et pages que le modèle exécute.',
  'empty.title': 'Rien ne tourne',
  'empty.body': 'Quand le modèle lance un programme ou ouvre une page, il apparaît ici. Rien de ce qu’il fait ne peut voler votre focus — c’est vous qui décidez de passer devant.',
  'unavailable': 'L’exécution de programmes graphiques n’est pas disponible sur ce système.',
  'log.title': 'Ce que le modèle a fait',
  'log.failed': 'échec',
  'target.stop': 'Arrêter',
  'target.takeOver': 'Prendre la main',
  'target.handBack': 'Rendre',
  'target.showTab': 'Afficher l’onglet',
  'live.offline': 'La vue en direct se reconnecte…',
}

/** German copy. */
export const de: typeof en = {
  'type.label': 'Apps',
  'guide.title': 'Apps beobachten',
  'guide.description': 'Sehen und eingreifen, was das Modell laufen lässt.',
  'empty.title': 'Nichts läuft',
  'empty.body': 'Wenn das Modell ein Programm startet oder eine Seite öffnet, erscheint es hier. Nichts, was es tut, kann Ihren Fokus stehlen — Sie holen selbst nach vorn.',
  'unavailable': 'Grafikprogramme laufen auf diesem System nicht.',
  'log.title': 'Was das Modell tat',
  'log.failed': 'fehlgeschlagen',
  'target.stop': 'Beenden',
  'target.takeOver': 'Übernehmen',
  'target.handBack': 'Zurückgeben',
  'target.showTab': 'Tab anzeigen',
  'live.offline': 'Die Live-Ansicht verbindet sich neu…',
}

/** Russian copy. */
export const ru: typeof en = {
  'type.label': 'Приложения',
  'guide.title': 'Наблюдать за приложениями',
  'guide.description': 'Смотреть и вмешиваться в то, что запускает модель.',
  'empty.title': 'Ничего не запущено',
  'empty.body': 'Когда модель запускает программу или открывает страницу, она появится здесь. Ничто из её действий не может украсть ваш фокус — вперёд выводите только вы.',
  'unavailable': 'Запуск графических программ на этой системе недоступен.',
  'log.title': 'Что делала модель',
  'log.failed': 'ошибка',
  'target.stop': 'Остановить',
  'target.takeOver': 'Забрать себе',
  'target.handBack': 'Вернуть',
  'target.showTab': 'Показать вкладку',
  'live.offline': 'Живой вид переподключается…',
}

/** Portuguese copy. */
export const pt: typeof en = {
  'type.label': 'Aplicativos',
  'guide.title': 'Ver aplicativos',
  'guide.description': 'Ver e intervir nos programas e páginas que o modelo executa.',
  'empty.title': 'Nada está em execução',
  'empty.body': 'Quando o modelo inicia um programa ou abre uma página, ela aparece aqui. Nada do que ele faz pode roubar seu foco — você traz algo para a frente.',
  'unavailable': 'Executar programas gráficos não está disponível neste sistema.',
  'log.title': 'O que o modelo fez',
  'log.failed': 'falhou',
  'target.stop': 'Parar',
  'target.takeOver': 'Assumir',
  'target.handBack': 'Devolver',
  'target.showTab': 'Mostrar aba',
  'live.offline': 'A visão ao vivo está reconectando…',
}
