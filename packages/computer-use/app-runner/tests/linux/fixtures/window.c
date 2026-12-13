/* Spike: a GTK 4 fixture window (entry, button, label), for the accessibility check. */
#include <gtk/gtk.h>

static void on_clicked(GtkButton *button, gpointer label) {
  gtk_label_set_text(GTK_LABEL(label), "Clicked!");
  g_print("CLICKED\n");
}

static void on_changed(GtkEditable *editable, gpointer user_data) {
  g_print("ENTRY %s\n", gtk_editable_get_text(editable));
}

static void on_activate(GtkApplication *app, gpointer user_data) {
  GtkWidget *win = gtk_application_window_new(app);
  gtk_window_set_title(GTK_WINDOW(win), "Spike GTK4");
  gtk_window_set_default_size(GTK_WINDOW(win), 640, 220);
  GtkWidget *box = gtk_box_new(GTK_ORIENTATION_VERTICAL, 10);
  gtk_widget_set_margin_top(box, 12);
  gtk_widget_set_margin_bottom(box, 12);
  gtk_widget_set_margin_start(box, 12);
  gtk_widget_set_margin_end(box, 12);
  GtkWidget *entry = gtk_entry_new();
  gtk_entry_set_placeholder_text(GTK_ENTRY(entry), "type here");
  GtkWidget *button = gtk_button_new_with_label("Apply");
  GtkWidget *label = gtk_label_new("Ready");
  g_signal_connect(button, "clicked", G_CALLBACK(on_clicked), label);
  g_signal_connect(entry, "changed", G_CALLBACK(on_changed), NULL);
  gtk_box_append(GTK_BOX(box), entry);
  gtk_box_append(GTK_BOX(box), button);
  gtk_box_append(GTK_BOX(box), label);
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
