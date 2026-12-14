/* Spike: a GTK 4 fixture window (entry, button, labels, a tall scroll view), for the accessibility check. */
#include <gtk/gtk.h>

static void on_clicked(GtkButton *button, gpointer label) {
  gtk_label_set_text(GTK_LABEL(label), "Clicked!");
  g_print("CLICKED\n");
}

static void on_changed(GtkEditable *editable, gpointer user_data) {
  g_print("ENTRY %s\n", gtk_editable_get_text(editable));
}

/* The scroll position as a label, so a driver-side wheel check can read it back
   through the accessibility tree without a second channel. */
static void on_scrolled(GtkAdjustment *adjustment, gpointer label) {
  char text[64];
  g_snprintf(text, sizeof text, "scroll %.0f", gtk_adjustment_get_value(adjustment));
  gtk_label_set_text(GTK_LABEL(label), text);
}

static void on_activate(GtkApplication *app, gpointer user_data) {
  GtkWidget *win = gtk_application_window_new(app);
  gtk_window_set_title(GTK_WINDOW(win), "Spike GTK4");
  gtk_window_set_default_size(GTK_WINDOW(win), 640, 420);
  GtkWidget *box = gtk_box_new(GTK_ORIENTATION_VERTICAL, 10);
  gtk_widget_set_margin_top(box, 12);
  gtk_widget_set_margin_bottom(box, 12);
  gtk_widget_set_margin_start(box, 12);
  gtk_widget_set_margin_end(box, 12);
  GtkWidget *entry = gtk_entry_new();
  gtk_entry_set_placeholder_text(GTK_ENTRY(entry), "type here");
  GtkWidget *button = gtk_button_new_with_label("Apply");
  GtkWidget *label = gtk_label_new("Ready");
  GtkWidget *scrollStatus = gtk_label_new("scroll 0");
  GtkWidget *scrolled = gtk_scrolled_window_new();
  gtk_widget_set_vexpand(scrolled, TRUE);
  GtkWidget *view = gtk_text_view_new();
  gtk_text_view_set_editable(GTK_TEXT_VIEW(view), FALSE);
  gtk_widget_set_focusable(view, FALSE);
  GtkTextBuffer *buffer = gtk_text_buffer_new(NULL);
  for (int i = 1; i <= 200; i++) {
    char line[32];
    g_snprintf(line, sizeof line, "line %d\n", i);
    GtkTextIter end;
    gtk_text_buffer_get_end_iter(buffer, &end);
    gtk_text_buffer_insert(buffer, &end, line, -1);
  }
  gtk_text_view_set_buffer(GTK_TEXT_VIEW(view), buffer);
  gtk_scrolled_window_set_child(GTK_SCROLLED_WINDOW(scrolled), view);
  g_signal_connect(gtk_scrolled_window_get_vadjustment(GTK_SCROLLED_WINDOW(scrolled)),
                   "value-changed", G_CALLBACK(on_scrolled), scrollStatus);
  g_signal_connect(button, "clicked", G_CALLBACK(on_clicked), label);
  g_signal_connect(entry, "changed", G_CALLBACK(on_changed), NULL);
  gtk_box_append(GTK_BOX(box), entry);
  gtk_box_append(GTK_BOX(box), button);
  gtk_box_append(GTK_BOX(box), label);
  gtk_box_append(GTK_BOX(box), scrollStatus);
  gtk_box_append(GTK_BOX(box), scrolled);
  gtk_window_set_child(GTK_WINDOW(win), box);
  gtk_window_present(GTK_WINDOW(win));
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  GtkApplication *app = gtk_application_new("spike.gtk4", G_APPLICATION_NON_UNIQUE);
  g_signal_connect(app, "activate", G_CALLBACK(on_activate), NULL);
  int status = g_application_run(G_APPLICATION(app), argc, argv);
  g_object_unref(app);
  return status;
}
